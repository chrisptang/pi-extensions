import type {
	ExtensionAPI,
	ExtensionCommandContext,
	ExtensionContext,
	SessionEntry,
} from "@earendil-works/pi-coding-agent";
import { resolveTitleModel } from "./alias.js";
import { buildTitleGenerationContext, extractCompactTurns } from "./context.js";
import { generateSessionTitle } from "./generator.js";
import { resolveTitlePrompt } from "./prompt-file.js";
import { loadSettings } from "./settings.js";

const AUTO_TITLE_ENTRY_TYPE = "auto-title:generated";

interface AutoTitleEntryData {
	name: string;
	turn?: number;
}

function loadTitlePrompt(ctx: ExtensionContext): string | undefined {
	return resolveTitlePrompt({
		cwd: ctx.cwd,
		projectTrusted: ctx.isProjectTrusted(),
		warn: (message) => {
			if (ctx.hasUI) ctx.ui.notify(message, "warning");
		},
	});
}

function readLastAutoTitle(
	currentName: string,
	entries: readonly SessionEntry[],
): { turn?: number } | undefined {
	for (let i = entries.length - 1; i >= 0; i -= 1) {
		const entry = entries[i];
		if (entry.type === "custom" && entry.customType === AUTO_TITLE_ENTRY_TYPE) {
			const data = entry.data as Partial<AutoTitleEntryData> | undefined;
			if (typeof data?.name === "string" && data.name.trim() === currentName) {
				return {
					turn:
						typeof data.turn === "number" && Number.isInteger(data.turn) ? data.turn : undefined,
				};
			}
			return undefined;
		}
		if (entry.type === "session_info") {
			const infoName = entry.name?.trim();
			if (infoName && infoName.length > 0) return undefined;
		}
	}
	return undefined;
}

interface SessionTitlingState {
	named: boolean;
	manualName: boolean;
	lastTriggeredTurn?: number;
	pendingAutoName?: string;
	inFlightController?: AbortController;
}

export default function autoTitle(pi: ExtensionAPI): void {
	let state: SessionTitlingState = {
		named: false,
		manualName: false,
	};

	const resetState = (ctx: ExtensionContext) => {
		state.inFlightController?.abort();
		const currentName = pi.getSessionName()?.trim();
		const hasName = currentName !== undefined && currentName.length > 0;
		const autoTitleEntry =
			hasName && currentName
				? readLastAutoTitle(currentName, ctx.sessionManager.getEntries())
				: undefined;

		state = {
			named: hasName,
			manualName: hasName && !autoTitleEntry,
			...(autoTitleEntry?.turn !== undefined ? { lastTriggeredTurn: autoTitleEntry.turn } : {}),
		};
	};

	const applyAutoTitle = (title: string, turn?: number) => {
		const normalized = title.trim();
		state.pendingAutoName = normalized;
		state.named = true;
		state.manualName = false;
		if (turn !== undefined) state.lastTriggeredTurn = turn;
		pi.setSessionName(normalized);
		const data: AutoTitleEntryData =
			turn !== undefined ? { name: normalized, turn } : { name: normalized };
		pi.appendEntry(AUTO_TITLE_ENTRY_TYPE, data);
	};

	pi.on("session_start", (_event, ctx) => {
		resetState(ctx);
	});

	pi.on("session_info_changed", (event) => {
		const trimmed = event.name?.trim();
		if (trimmed && trimmed.length > 0) {
			state.named = true;
			if (state.pendingAutoName === trimmed) {
				state.pendingAutoName = undefined;
				state.manualName = false;
			} else {
				state.pendingAutoName = undefined;
				state.manualName = true;
			}
		} else {
			state.pendingAutoName = undefined;
			state.named = false;
			state.manualName = false;
		}
	});

	pi.on("agent_settled", async (_event, ctx) => {
		const settings = loadSettings({
			cwd: ctx.cwd,
			isProjectTrusted: ctx.isProjectTrusted(),
		});

		if (!settings.enabled) return;

		// Count real user turns from the session, not agent runs: queued
		// messages and injected turns (e.g. subagent completions) also start
		// runs and must not satisfy or overshoot the trigger.
		const entries = ctx.sessionManager.getEntries();
		const currentName = pi.getSessionName()?.trim();
		if (currentName && !state.named) {
			state.named = true;
			state.manualName = !readLastAutoTitle(currentName, entries);
		}

		const userTurns = extractCompactTurns(entries).length;
		if (state.lastTriggeredTurn === userTurns) return;

		const shouldInitialTrigger = !state.named && userTurns >= settings.triggerTurn;
		const shouldRefreshTrigger =
			state.named &&
			!state.manualName &&
			userTurns > 0 &&
			userTurns % settings.refreshInterval === 0;
		if (!shouldInitialTrigger && !shouldRefreshTrigger) return;

		// Record the triggering turn before awaiting to prevent duplicate runs on injected settles.
		state.lastTriggeredTurn = userTurns;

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
				currentTitle: currentName,
				systemPrompt: loadTitlePrompt(ctx),
				maxLength: settings.maxTitleLength,
				signal: controller.signal,
			});

			if (!title || controller.signal.aborted || state.manualName) return;
			if (pi.getSessionName()?.trim() !== currentName) return;
			if (title === currentName) {
				// Remember the check across reloads without emitting a redundant rename.
				pi.appendEntry(AUTO_TITLE_ENTRY_TYPE, { name: title, turn: userTurns });
			} else {
				applyAutoTitle(title, userTurns);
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
				const userTurns = extractCompactTurns(entries).length;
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
						applyAutoTitle(title, userTurns);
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
					state.pendingAutoName = undefined;
					state.named = true;
					state.manualName = true;
					pi.setSessionName(customName);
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
				`  • Refresh interval: ${settings.refreshInterval} turns`,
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
