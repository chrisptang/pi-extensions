import type {
	ExtensionAPI,
	ExtensionCommandContext,
	ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { resolveTitleModel } from "./alias.js";
import { buildTitleGenerationContext, extractCompactTurns } from "./context.js";
import { generateSessionTitle } from "./generator.js";
import { resolveTitlePrompt } from "./prompt-file.js";
import { loadSettings } from "./settings.js";

function loadTitlePrompt(ctx: ExtensionContext): string | undefined {
	return resolveTitlePrompt({
		cwd: ctx.cwd,
		projectTrusted: ctx.isProjectTrusted(),
		warn: (message) => {
			if (ctx.hasUI) ctx.ui.notify(message, "warning");
		},
	});
}

interface SessionTitlingState {
	named: boolean;
	inFlightController?: AbortController;
}

export default function autoTitle(pi: ExtensionAPI): void {
	let state: SessionTitlingState = {
		named: false,
	};

	const resetState = () => {
		state.inFlightController?.abort();
		const currentName = pi.getSessionName();

		state = {
			named: currentName !== undefined && currentName.trim().length > 0,
		};
	};

	pi.on("session_start", () => {
		resetState();
	});

	pi.on("session_info_changed", (event) => {
		if (event.name && event.name.trim().length > 0) {
			state.named = true;
		} else {
			state.named = false;
		}
	});

	pi.on("agent_settled", async (_event, ctx) => {
		const settings = loadSettings({
			cwd: ctx.cwd,
			isProjectTrusted: ctx.isProjectTrusted(),
		});

		if (!settings.enabled) return;
		if (state.named) return;
		if (pi.getSessionName()) {
			state.named = true;
			return;
		}

		// Count real user turns from the session, not agent runs: queued
		// messages and injected turns (e.g. subagent completions) also start
		// runs and must not satisfy or overshoot the trigger.
		const entries = ctx.sessionManager.getEntries();
		if (extractCompactTurns(entries).length < settings.triggerTurn) {
			return;
		}

		// Mark as named to prevent duplicate triggers
		state.named = true;

		state.inFlightController?.abort();
		const controller = new AbortController();
		state.inFlightController = controller;

		try {
			const model = resolveTitleModel({
				requestedModelOrAlias: settings.model,
				modelRegistry: ctx.modelRegistry,
				currentModel: ctx.model,
				fallbackToCurrentModel: settings.fallbackToCurrentModel,
			});

			if (!model) return;

			const contextText = buildTitleGenerationContext(entries);
			if (!contextText) return;

			const title = await generateSessionTitle({
				model,
				completer: ctx.modelRegistry,
				conversationContext: contextText,
				systemPrompt: loadTitlePrompt(ctx),
				maxLength: settings.maxTitleLength,
				signal: controller.signal,
			});

			if (title && !controller.signal.aborted) {
				// Only set if user hasn't explicitly set a name in the meantime
				if (!pi.getSessionName()) {
					pi.setSessionName(title);
				}
			}
		} catch {
			// Silent on background naming failures
		} finally {
			if (state.inFlightController === controller) {
				state.inFlightController = undefined;
			}
		}
	});

	pi.on("session_shutdown", () => {
		state.inFlightController?.abort();
		state.inFlightController = undefined;
	});

	pi.registerCommand("auto-title", {
		description: "Generate a session title, show status, or set a title",
		getArgumentCompletions: (prefix) => {
			const items = ["status", "set"]
				.filter((value) => value.startsWith(prefix))
				.map((value) => ({ value, label: value }));
			return items.length > 0 ? items : null;
		},
		handler: async (args: string, cmdCtx: ExtensionCommandContext) => {
			const sub = args.trim();
			const isTrusted =
				typeof cmdCtx.isProjectTrusted === "function" ? cmdCtx.isProjectTrusted() : false;
			const settings = loadSettings({
				cwd: cmdCtx.cwd,
				isProjectTrusted: isTrusted,
			});

			if (sub === "") {
				const model = resolveTitleModel({
					requestedModelOrAlias: settings.model,
					modelRegistry: cmdCtx.modelRegistry,
					currentModel: cmdCtx.model,
					fallbackToCurrentModel: settings.fallbackToCurrentModel,
				});

				if (!model) {
					if (cmdCtx.hasUI) {
						cmdCtx.ui.notify(
							`auto-title: Could not resolve a usable model for "${settings.model}".`,
							"error",
						);
					}
					return;
				}

				const entries = cmdCtx.sessionManager.getEntries();
				const contextText = buildTitleGenerationContext(entries);
				if (!contextText) {
					if (cmdCtx.hasUI) {
						cmdCtx.ui.notify(
							"auto-title: No conversation context found to generate title.",
							"warning",
						);
					}
					return;
				}

				state.inFlightController?.abort();
				const controller = new AbortController();
				state.inFlightController = controller;

				try {
					const title = await generateSessionTitle({
						model,
						completer: cmdCtx.modelRegistry,
						conversationContext: contextText,
						systemPrompt: loadTitlePrompt(cmdCtx),
						maxLength: settings.maxTitleLength,
						signal: controller.signal,
					});

					if (controller.signal.aborted) return;
					if (title) {
						pi.setSessionName(title);
						state.named = true;
						if (cmdCtx.hasUI) {
							cmdCtx.ui.notify(`Session title set to: "${title}"`, "info");
						}
					} else if (cmdCtx.hasUI) {
						cmdCtx.ui.notify("auto-title: Failed to generate title from model.", "error");
					}
				} finally {
					if (state.inFlightController === controller) {
						state.inFlightController = undefined;
					}
				}
				return;
			}

			if (sub.startsWith("set ")) {
				const customName = sub.slice(4).trim();
				if (customName) {
					state.inFlightController?.abort();
					state.inFlightController = undefined;
					pi.setSessionName(customName);
					state.named = true;
					if (cmdCtx.hasUI) {
						cmdCtx.ui.notify(`Session title set to: "${customName}"`, "info");
					}
				}
				return;
			}

			if (sub !== "status") {
				const usage = "Usage: /auto-title | /auto-title status | /auto-title set <name>";
				if (!cmdCtx.hasUI) throw new Error(usage);
				cmdCtx.ui.notify(usage, "error");
				return;
			}

			if (!cmdCtx.hasUI) {
				throw new Error("auto-title: Status is only available in TUI and RPC modes.");
			}

			const currentName = pi.getSessionName() ?? "(none)";
			const userTurns = extractCompactTurns(cmdCtx.sessionManager.getEntries()).length;
			const info = [
				`Auto-Title Status:`,
				`  • Current title: ${currentName}`,
				`  • Configured model: ${settings.model}`,
				`  • Trigger turn: ${settings.triggerTurn} (Current user turns: ${userTurns})`,
				`  • Enabled: ${settings.enabled}`,
				``,
				`Usage:`,
				`  /auto-title             - Generate a title now`,
				`  /auto-title status      - Show status`,
				`  /auto-title set <name>  - Set session title`,
			].join("\n");

			if (cmdCtx.hasUI) {
				cmdCtx.ui.notify(info, "info");
			}
		},
	});
}
