import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { sanitizeTerminalText } from "@narumitw/pi-tui-kit/terminal-text";
import { type ExtractBranchOptions, extractBranchConversation } from "./context.js";
import { createSuggestionEditorFactory, SuggestionEditorController } from "./editor.js";
import { generateSuggestion, resolveSuggestionModel } from "./generator.js";
import { formatModelSummary, formatPromptSummary, showPromptSuggestionMenu } from "./menu.js";
import { awaitPromptFileWrites, resolvePromptFile } from "./prompt-file.js";
import {
	awaitSettingsWrites,
	loadEffectiveSettings,
	type PromptSuggestionSettings,
	userSettingsPath,
} from "./settings.js";

const UNSUPPORTED_ARGS_MESSAGE =
	"/prompt-suggestion does not accept arguments. Run /prompt-suggestion to open the configuration menu.";
const UNSUPPORTED_MODE_MESSAGE = "/prompt-suggestion requires an interactive TUI or RPC session.";

export interface PromptSuggestionDependencies {
	agentDir?: string;
	timeoutMs?: number;
	loadSettings?: typeof loadEffectiveSettings;
	resolvePrompt?: typeof resolvePromptFile;
	resolveModel?: typeof resolveSuggestionModel;
	generateSuggestion?: typeof generateSuggestion;
	showMenu?: typeof showPromptSuggestionMenu;
	onTaskCreated?: (task: Promise<void>) => void;
}

interface StartGenerationParams {
	manual: boolean;
	aborted: boolean;
	leafId: string | null;
}

function toExtractBranchOptions(settings: PromptSuggestionSettings): ExtractBranchOptions {
	return {
		maxTurns: settings.maxTurns,
		maxContextChars: settings.maxContextChars,
		includeImagePlaceholders: settings.includeImagePlaceholders,
		includeToolNames: settings.includeToolNames,
		maxToolNamesPerMessage: settings.maxToolNamesPerMessage,
		includeToolResults: settings.includeToolResults,
	};
}

/**
 * Show an inline ghost next-prompt suggestion in Pi's empty editor once the agent
 * settles and the active branch meets the configured user-message threshold.
 */
export default function promptSuggestion(
	pi: ExtensionAPI,
	dependencies: PromptSuggestionDependencies = {},
): void {
	const loadSettings = dependencies.loadSettings ?? loadEffectiveSettings;
	const resolvePrompt = dependencies.resolvePrompt ?? resolvePromptFile;
	const resolveModel = dependencies.resolveModel ?? resolveSuggestionModel;
	const runGenerate = dependencies.generateSuggestion ?? generateSuggestion;
	const openMenu = dependencies.showMenu ?? showPromptSuggestionMenu;

	let generation = 0;
	let activeAbort: AbortController | undefined;
	let activeCtx: ExtensionContext | undefined;
	let uiPromptDepth = 0;
	let lastGeneratedLeafId: string | null | undefined;
	let lastModelWarning: string | undefined;
	const reportedWarnings = new Set<string>();

	const cancelInFlight = (): void => {
		generation += 1;
		activeAbort?.abort();
		activeAbort = undefined;
	};

	const editorController = new SuggestionEditorController({
		getTheme: () => activeCtx?.ui.theme,
		onUserEdit: () => cancelInFlight(),
	});

	const invalidate = (resetLeaf: boolean): void => {
		cancelInFlight();
		editorController.clearSuggestion();
		if (resetLeaf) lastGeneratedLeafId = undefined;
	};

	const warnOnce = (ctx: ExtensionContext, message: string): void => {
		const cleaned = sanitizeSingleLine(message);
		if (!cleaned || reportedWarnings.has(cleaned) || !ctx.hasUI) return;
		reportedWarnings.add(cleaned);
		notifySafely(ctx, cleaned, "warning");
	};

	const trackTask = (task: Promise<void>): void => {
		const safe = task.catch(() => undefined);
		dependencies.onTaskCreated?.(safe);
	};

	const isEligible = (
		ctx: ExtensionContext,
		token: number,
		signal: AbortSignal,
		expectedLeafId: string | null,
	): boolean => {
		if (token !== generation || signal.aborted || ctx !== activeCtx) return false;
		if (ctx.mode !== "tui" || uiPromptDepth > 0) return false;
		if (!ctx.isIdle() || ctx.hasPendingMessages()) return false;
		if (ctx.sessionManager.getLeafId() !== expectedLeafId) return false;
		if (ctx.ui.getEditorText().length > 0 || !editorController.isEditorEmpty()) return false;
		return true;
	};

	const startGeneration = (ctx: ExtensionContext, params: StartGenerationParams): Promise<void> => {
		cancelInFlight();
		const token = generation;
		const controller = new AbortController();
		activeAbort = controller;

		return (async () => {
			try {
				const loaded = await loadSettings({
					cwd: ctx.cwd,
					projectTrusted: ctx.isProjectTrusted(),
					agentDir: dependencies.agentDir,
				});
				if (!isEligible(ctx, token, controller.signal, params.leafId)) return;

				for (const warning of loaded.warnings) warnOnce(ctx, warning);
				if (!params.manual) {
					if (!loaded.settings.enabled) {
						editorController.clearSuggestion();
						return;
					}
					if (loaded.settings.skipOnAbort && params.aborted) return;
				}

				const snapshot = extractBranchConversation(
					ctx.sessionManager.getBranch(),
					toExtractBranchOptions(loaded.settings),
				);
				if (!snapshot.contextText) {
					if (params.manual) {
						notifySafely(ctx, "No conversation messages on the current branch yet.", "info");
					}
					return;
				}
				if (!params.manual) {
					if (snapshot.userMessageCount < loaded.settings.minUserMessages) return;
					if (
						snapshot.lastAssistantStopReason === "error" ||
						snapshot.lastAssistantStopReason === "aborted"
					) {
						return;
					}
				}

				const promptResolution = await resolvePrompt({
					cwd: ctx.cwd,
					projectTrusted: ctx.isProjectTrusted(),
					agentDir: dependencies.agentDir,
				});
				if (!isEligible(ctx, token, controller.signal, params.leafId)) return;

				for (const error of promptResolution.errors) warnOnce(ctx, error);

				const resolvedModel = resolveModel({
					configuredModel: loaded.settings.model,
					currentModel: ctx.model,
					modelRegistry: ctx.modelRegistry,
				});
				lastModelWarning = resolvedModel.warning;
				if (!resolvedModel.model) {
					if (params.manual) {
						notifySafely(
							ctx,
							resolvedModel.warning ?? "No active session model is available.",
							"warning",
						);
					}
					return;
				}

				lastGeneratedLeafId = params.leafId;
				const suggestion = await runGenerate({
					model: resolvedModel.model,
					modelRegistry: ctx.modelRegistry,
					conversationContext: snapshot.contextText,
					systemPrompt: promptResolution.prompt?.text,
					maxChars: loaded.settings.maxChars,
					maxOutputTokens: loaded.settings.maxOutputTokens,
					signal: controller.signal,
					timeoutMs: dependencies.timeoutMs,
				});
				if (!isEligible(ctx, token, controller.signal, params.leafId)) return;

				if (suggestion) {
					editorController.setSuggestion(suggestion);
				} else if (params.manual) {
					notifySafely(ctx, "No follow-up suggestion generated for this branch.", "info");
				}
			} finally {
				if (activeAbort === controller) activeAbort = undefined;
			}
		})();
	};

	pi.on("session_start", (_event, ctx) => {
		invalidate(true);
		uiPromptDepth = 0;
		lastModelWarning = undefined;
		reportedWarnings.clear();
		activeCtx = ctx;

		if (ctx.mode !== "tui") {
			editorController.detach();
			return;
		}

		const previousFactory = ctx.ui.getEditorComponent?.();
		ctx.ui.setEditorComponent(createSuggestionEditorFactory(editorController, { previousFactory }));

		// Surface malformed settings once on start without blocking session initialization.
		const token = generation;
		trackTask(
			loadSettings({
				cwd: ctx.cwd,
				projectTrusted: ctx.isProjectTrusted(),
				agentDir: dependencies.agentDir,
			}).then((loaded) => {
				if (token !== generation || ctx !== activeCtx) return;
				for (const warning of loaded.warnings) warnOnce(ctx, warning);
			}),
		);
	});

	pi.on("agent_settled", (event, ctx) => {
		// Fire-and-forget strictly: Pi awaits extension event listeners sequentially.
		if (ctx.mode !== "tui") return;
		activeCtx = ctx;
		if (uiPromptDepth > 0 || ctx.hasPendingMessages()) return;
		if (ctx.ui.getEditorText().length > 0 || !editorController.isEditorEmpty()) return;

		const leafId = ctx.sessionManager.getLeafId();
		if (lastGeneratedLeafId !== undefined && lastGeneratedLeafId === leafId) return;
		if (ctx.sessionManager.getBranch().length === 0) return;

		trackTask(
			startGeneration(ctx, {
				manual: false,
				aborted: event.aborted,
				leafId,
			}),
		);
	});

	pi.on("agent_start", () => invalidate(true));
	pi.on("input", () => invalidate(true));
	pi.on("session_before_tree", () => invalidate(true));
	pi.on("session_tree", () => invalidate(true));
	pi.on("ui_prompt_start", () => {
		uiPromptDepth += 1;
		invalidate(false);
	});
	pi.on("ui_prompt_end", () => {
		uiPromptDepth = Math.max(0, uiPromptDepth - 1);
	});
	pi.on("session_shutdown", async () => {
		invalidate(true);
		editorController.detach();
		activeCtx = undefined;
		uiPromptDepth = 0;
		await Promise.all([awaitSettingsWrites(), awaitPromptFileWrites()]);
	});

	pi.registerCommand("prompt-suggestion", {
		description: "Configure inline next-prompt suggestions and system prompt overrides",
		handler: async (args, ctx) => {
			if (args.trim().length > 0) {
				if (ctx.hasUI) {
					notifySafely(ctx, UNSUPPORTED_ARGS_MESSAGE, "error");
					return;
				}
				throw new Error(UNSUPPORTED_ARGS_MESSAGE);
			}
			if (!ctx.hasUI) {
				throw new Error(UNSUPPORTED_MODE_MESSAGE);
			}
			if (ctx.mode !== "tui") {
				const projectTrusted = ctx.isProjectTrusted();
				const [loaded, promptResolution] = await Promise.all([
					loadSettings({ cwd: ctx.cwd, projectTrusted, agentDir: dependencies.agentDir }),
					resolvePrompt({ cwd: ctx.cwd, projectTrusted, agentDir: dependencies.agentDir }),
				]);
				const resolvedModel = resolveModel({
					configuredModel: loaded.settings.model,
					currentModel: ctx.model,
					modelRegistry: ctx.modelRegistry,
				});
				notifySafely(
					ctx,
					`Prompt Suggestion · enabled: ${loaded.settings.enabled ? "on" : "off"} · ` +
						`minUserMessages: ${loaded.settings.minUserMessages} · targetChars: ${loaded.settings.maxChars} · ` +
						`maxOutputTokens: ${loaded.settings.maxOutputTokens} · context: ${loaded.settings.maxTurns} turns / ${loaded.settings.maxContextChars} chars · ` +
						`model: ${formatModelSummary(loaded.settings.model, resolvedModel)} · ` +
						`prompt: ${formatPromptSummary(promptResolution)} · ` +
						`settings: ${userSettingsPath(dependencies.agentDir)}`,
					"info",
				);
				return;
			}

			activeCtx = ctx;
			const action = await openMenu(ctx, {
				agentDir: dependencies.agentDir,
				loadSettings,
				resolvePrompt,
				resolveModel,
				getActiveSuggestion: () => editorController.getSuggestion(),
				getBranchStats: (settings) => {
					const snapshot = extractBranchConversation(
						ctx.sessionManager.getBranch(),
						toExtractBranchOptions(settings),
					);
					return {
						userMessageCount: snapshot.userMessageCount,
						hasContext: snapshot.contextText.length > 0,
					};
				},
				getLastModelWarning: () => lastModelWarning,
				onSettingsChanged: (effective) => {
					if (!effective.settings.enabled) {
						invalidate(false);
					}
				},
			});

			if (action === "clear") {
				editorController.clearSuggestion();
				return;
			}
			if (action === "generate") {
				if (!ctx.isIdle()) {
					notifySafely(
						ctx,
						"Wait for the current turn to finish before generating a suggestion.",
						"warning",
					);
					return;
				}
				if (ctx.ui.getEditorText().length > 0) {
					notifySafely(ctx, "Clear the editor before generating an inline suggestion.", "warning");
					return;
				}
				if (ctx.sessionManager.getBranch().length === 0) {
					notifySafely(ctx, "No conversation messages on the current branch yet.", "info");
					return;
				}
				trackTask(
					startGeneration(ctx, {
						manual: true,
						aborted: false,
						leafId: ctx.sessionManager.getLeafId(),
					}),
				);
			}
		},
	});
}

function sanitizeSingleLine(text: string): string {
	return sanitizeTerminalText(text).replace(/\s+/gu, " ").trim();
}

function notifySafely(
	ctx: ExtensionContext,
	message: string,
	level: Parameters<ExtensionContext["ui"]["notify"]>[1],
): void {
	try {
		ctx.ui.notify(sanitizeSingleLine(message), level);
	} catch {
		// Session context may have already been replaced.
	}
}
