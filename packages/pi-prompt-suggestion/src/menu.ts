import type {
	ExtensionCommandContext,
	KeybindingsManager,
	Theme,
} from "@earendil-works/pi-coding-agent";
import type { Component, TUI } from "@earendil-works/pi-tui";
import type { MenuChoiceItem, MenuContext, RunMenuResult } from "@narumitw/pi-tui-kit";
import { sanitizeTerminalText } from "@narumitw/pi-tui-kit/terminal-text";
import {
	buildDefaultSystemPrompt,
	type ResolvedSuggestionModel,
	resolveSuggestionModel,
} from "./generator.js";
import {
	deleteScopePromptFile,
	type PromptFileResolution,
	projectPromptPath,
	readScopePromptFile,
	resolvePromptFile,
	type ScopePromptReadResult,
	userPromptPath,
	writeScopePromptFile,
} from "./prompt-file.js";
import {
	DEFAULT_SETTINGS,
	type EffectiveSettingsLoadResult,
	loadEffectiveSettings,
	type PromptSuggestionSettings,
	type PromptSuggestionSettingsPatch,
	type SettingsFileLoadResult,
	updateSettingsFile,
	userSettingsPath,
} from "./settings.js";

const CURRENT_MODEL_ID = "__current__";
const CURRENT_MODEL_LABEL = "Current session model";
const MIN_USER_MESSAGE_CHOICES = ["1", "2", "3", "4", "5", "10"] as const;
const TARGET_CHAR_CHOICES = ["100", "150", "200", "300", "500"] as const;
const MAX_OUTPUT_TOKEN_CHOICES = ["2048", "4096", "8192", "16384", "32768"] as const;
const MAX_TURN_CHOICES = ["5", "8", "10", "15", "20", "30"] as const;
const MAX_CONTEXT_CHAR_CHOICES = ["10000", "30000", "50000", "100000", "200000"] as const;
const MAX_TOOL_NAME_CHOICES = ["4", "8", "16", "32"] as const;
const BOOLEAN_CHOICES = ["on", "off"] as const;

interface PromptSuggestionMenuState {
	effective: EffectiveSettingsLoadResult;
	promptResolution: PromptFileResolution;
	userPrompt: ScopePromptReadResult;
	projectPrompt?: ScopePromptReadResult;
	resolvedModel: ResolvedSuggestionModel;
	projectTrusted: boolean;
	userSettingsFilePath: string;
	userPromptFilePath: string;
	projectPromptFilePath: string;
	hasActiveSuggestion: boolean;
	activeSuggestion?: string;
	branchUserMessages: number;
	hasBranchContext: boolean;
	isIdle: boolean;
	isEditorEmpty: boolean;
	lastModelWarning?: string;
}

type MenuScreenId =
	| "main"
	| "settings"
	| "invalid-settings"
	| "model"
	| "prompt"
	| "view-prompt"
	| "status"
	| "help";

type MenuActionId =
	| "generate"
	| "clear"
	| "set-enabled"
	| "open-model"
	| "select-model"
	| "set-min-messages"
	| "set-max-chars"
	| "set-max-output-tokens"
	| "set-max-turns"
	| "set-max-context-chars"
	| "set-include-images"
	| "set-include-tool-names"
	| "set-max-tool-names"
	| "set-include-tool-results"
	| "set-skip-abort"
	| "edit-user-prompt"
	| "edit-project-prompt"
	| "reset-user-prompt"
	| "reset-project-prompt";

export type PromptSuggestionMenuResult = "generate" | "clear" | "closed";

export interface ShowPromptSuggestionMenuOptions {
	agentDir?: string;
	getActiveSuggestion: () => string | undefined;
	getBranchStats: (settings: PromptSuggestionSettings) => {
		userMessageCount: number;
		hasContext: boolean;
	};
	getLastModelWarning: () => string | undefined;
	onSettingsChanged?: (effective: EffectiveSettingsLoadResult) => void;
	loadSettings?: typeof loadEffectiveSettings;
	updateSettings?: typeof updateSettingsFile;
	resolvePrompt?: typeof resolvePromptFile;
	readPrompt?: typeof readScopePromptFile;
	writePrompt?: typeof writeScopePromptFile;
	deletePrompt?: typeof deleteScopePromptFile;
	resolveModel?: typeof resolveSuggestionModel;
}

type CustomOptions = Parameters<ExtensionCommandContext["ui"]["custom"]>[1];

type CustomFactory<T> = (
	tui: TUI,
	theme: Theme,
	keybindings: KeybindingsManager,
	done: (result: T) => void,
) => Component;

export async function showPromptSuggestionMenu(
	ctx: ExtensionCommandContext,
	options: ShowPromptSuggestionMenuOptions,
): Promise<PromptSuggestionMenuResult> {
	if (ctx.mode !== "tui") return "closed";
	const { defineMenu, runMenu } = await import("@narumitw/pi-tui-kit");
	if (ctx.signal?.aborted) return "closed";

	const loadSettings = options.loadSettings ?? loadEffectiveSettings;
	const saveSettings = options.updateSettings ?? updateSettingsFile;
	const resolvePrompt = options.resolvePrompt ?? resolvePromptFile;
	const readPrompt = options.readPrompt ?? readScopePromptFile;
	const writePrompt = options.writePrompt ?? writeScopePromptFile;
	const deletePrompt = options.deletePrompt ?? deleteScopePromptFile;
	const resolveModel = options.resolveModel ?? resolveSuggestionModel;

	const uSettingsPath = userSettingsPath(options.agentDir);
	const uPromptPath = userPromptPath(options.agentDir);
	const pPromptPath = projectPromptPath(ctx.cwd);
	let selectedAction: PromptSuggestionMenuResult = "closed";

	const loadState = async (): Promise<PromptSuggestionMenuState> => {
		const projectTrusted = ctx.isProjectTrusted();
		const [effective, promptResolution, userPrompt, projectPrompt] = await Promise.all([
			loadSettings({ cwd: ctx.cwd, projectTrusted, agentDir: options.agentDir }),
			resolvePrompt({ cwd: ctx.cwd, projectTrusted, agentDir: options.agentDir }),
			readPrompt(uPromptPath),
			projectTrusted ? readPrompt(pPromptPath) : Promise.resolve(undefined),
		]);
		const resolvedModel = resolveModel({
			configuredModel: effective.settings.model,
			currentModel: ctx.model,
			modelRegistry: ctx.modelRegistry,
		});
		const stats = options.getBranchStats(effective.settings);
		const activeSuggestion = options.getActiveSuggestion();
		return {
			effective,
			promptResolution,
			userPrompt,
			projectPrompt,
			resolvedModel,
			projectTrusted,
			userSettingsFilePath: uSettingsPath,
			userPromptFilePath: uPromptPath,
			projectPromptFilePath: pPromptPath,
			hasActiveSuggestion: activeSuggestion !== undefined,
			activeSuggestion,
			branchUserMessages: stats.userMessageCount,
			hasBranchContext: stats.hasContext,
			isIdle: ctx.isIdle(),
			isEditorEmpty: ctx.ui.getEditorText().length === 0,
			lastModelWarning: options.getLastModelWarning(),
		};
	};

	const applyUserPatch = async (
		patch: PromptSuggestionSettingsPatch,
		successMessage: string,
		signal: AbortSignal,
	): Promise<{ kind: "stay" } | { kind: "rejected" }> => {
		try {
			await saveSettings(patch, { settingsPath: uSettingsPath, signal });
			if (signal.aborted) return { kind: "rejected" };
			const refreshed = await loadSettings({
				cwd: ctx.cwd,
				projectTrusted: ctx.isProjectTrusted(),
				agentDir: options.agentDir,
			});
			options.onSettingsChanged?.(refreshed);
			notifySafely(ctx, successMessage, "info");
			return { kind: "stay" };
		} catch (error) {
			if (!signal.aborted) {
				notifySafely(
					ctx,
					`Prompt suggestion settings were not saved; the previous value remains active: ${formatError(error)}`,
					"error",
				);
			}
			return { kind: "rejected" };
		}
	};

	const applyIntegerSetting = async (
		key:
			| "minUserMessages"
			| "maxChars"
			| "maxOutputTokens"
			| "maxTurns"
			| "maxContextChars"
			| "maxToolNamesPerMessage",
		value: string | undefined,
		label: string,
		signal: AbortSignal,
	): Promise<{ kind: "stay" } | { kind: "rejected" }> => {
		const parsed = value ? Number.parseInt(value, 10) : Number.NaN;
		if (!Number.isInteger(parsed)) return { kind: "rejected" };
		return applyUserPatch({ [key]: parsed }, `${label}: ${parsed}.`, signal);
	};

	const applyBooleanSetting = async (
		key:
			| "enabled"
			| "includeImagePlaceholders"
			| "includeToolNames"
			| "includeToolResults"
			| "skipOnAbort",
		value: string | undefined,
		label: string,
		signal: AbortSignal,
	): Promise<{ kind: "stay" } | { kind: "rejected" }> => {
		if (value !== "on" && value !== "off") return { kind: "rejected" };
		return applyUserPatch({ [key]: value === "on" }, `${label}: ${value}.`, signal);
	};

	const editPromptScope = async (
		scope: "user" | "project",
		state: PromptSuggestionMenuState,
		signal: AbortSignal,
	): Promise<{ kind: "stay" } | { kind: "rejected" }> => {
		const targetPath = scope === "project" ? state.projectPromptFilePath : state.userPromptFilePath;
		const existing = scope === "project" ? state.projectPrompt : state.userPrompt;
		if (existing?.kind === "error") {
			notifySafely(
				ctx,
				`Cannot edit unreadable prompt file (${targetPath}): ${existing.reason}`,
				"error",
			);
			return { kind: "rejected" };
		}
		const prefill =
			existing?.kind === "loaded"
				? existing.text
				: buildDefaultSystemPrompt(state.effective.settings.maxChars);
		const title = `Prompt Suggestion · ${scope === "project" ? "Project" : "User"} system prompt (save empty to reset)`;
		const edited = await ctx.ui.editor(title, prefill);
		if (signal.aborted || edited === undefined) return { kind: "stay" };
		try {
			const outcome = await writePrompt(targetPath, edited, { signal });
			if (signal.aborted) return { kind: "rejected" };
			notifySafely(
				ctx,
				outcome === "saved"
					? `Saved ${scope} prompt override to ${targetPath}.`
					: `Removed empty ${scope} prompt override (${targetPath}).`,
				"info",
			);
			return { kind: "stay" };
		} catch (error) {
			if (!signal.aborted) {
				notifySafely(
					ctx,
					`Failed to save ${scope} prompt override: ${formatError(error)}`,
					"error",
				);
			}
			return { kind: "rejected" };
		}
	};

	const resetPromptScope = async (
		scope: "user" | "project",
		targetPath: string,
		signal: AbortSignal,
	): Promise<{ kind: "stay" } | { kind: "rejected" }> => {
		try {
			await deletePrompt(targetPath, { signal });
			if (signal.aborted) return { kind: "rejected" };
			notifySafely(ctx, `Removed ${scope} prompt override (${targetPath}).`, "info");
			return { kind: "stay" };
		} catch (error) {
			if (!signal.aborted) {
				notifySafely(
					ctx,
					`Failed to remove ${scope} prompt override: ${formatError(error)}`,
					"error",
				);
			}
			return { kind: "rejected" };
		}
	};

	const menu = defineMenu<PromptSuggestionMenuState, MenuScreenId, MenuActionId, MenuContext>({
		start: "main",
		screens: {
			main: ({ state }) => {
				const { settings, overriddenByProject } = state.effective;
				const enabledLabel = settings.enabled ? "on" : "off";
				const overrideBadge =
					overriddenByProject.length > 0
						? ` · project overrides: ${overriddenByProject.join(", ")}`
						: "";
				const lines = [
					`Enabled: ${enabledLabel} (min ${settings.minUserMessages} user msgs, target ${settings.maxChars} chars, max output ${settings.maxOutputTokens} tok)${overrideBadge}`,
					`Context: last ${settings.maxTurns} turns · ${settings.maxContextChars} chars`,
					`Model: ${formatModelSummary(settings.model, state.resolvedModel)}`,
					`System prompt: ${formatPromptSummary(state.promptResolution)}`,
				];
				if (state.resolvedModel.warning) {
					lines.push(`Warning: ${cleanLine(state.resolvedModel.warning)}`);
				}
				if (state.activeSuggestion) {
					lines.push(`Active: ${truncatePreview(state.activeSuggestion, 72)}`);
				}
				const generateDisabledReason = !state.isIdle
					? "Wait until the current turn finishes"
					: !state.hasBranchContext
						? "No conversation messages on this branch yet"
						: !state.isEditorEmpty
							? "Clear the editor first"
							: undefined;
				return {
					kind: "actions",
					title: "Prompt Suggestion",
					lines,
					items: [
						{
							id: "settings",
							label: "Settings",
							description: "Toggle auto-suggestions, model, context window, and output budget",
							to: state.effective.user.kind === "invalid" ? "invalid-settings" : "settings",
						},
						{
							id: "prompt",
							label: "System prompt",
							description: "View, edit, or reset the Markdown system prompt override",
							to: "prompt",
						},
						{
							id: "generate",
							label: "Generate now",
							description: "Request one suggestion for the current branch",
							action: "generate",
							disabled: generateDisabledReason !== undefined,
							disabledReason: generateDisabledReason,
						},
						...(state.hasActiveSuggestion
							? [
									{
										id: "clear" as const,
										label: "Clear suggestion",
										description: "Remove the current ghost suggestion from the editor",
										action: "clear" as const,
									},
								]
							: []),
						{
							id: "status",
							label: "Status",
							description: "Inspect resolved values, file paths, and warnings",
							to: "status",
						},
						{
							id: "help",
							label: "Help",
							description: "Triggers, keybindings, prompt files, and persistence",
							to: "help",
						},
					],
					hint: "close",
				};
			},
			settings: ({ state }) => {
				const userValues =
					state.effective.user.kind === "loaded" ? state.effective.user.settings : {};
				const enabled = userValues.enabled ?? DEFAULT_SETTINGS.enabled;
				const minUserMessages = userValues.minUserMessages ?? DEFAULT_SETTINGS.minUserMessages;
				const maxChars = userValues.maxChars ?? DEFAULT_SETTINGS.maxChars;
				const maxOutputTokens = userValues.maxOutputTokens ?? DEFAULT_SETTINGS.maxOutputTokens;
				const maxTurns = userValues.maxTurns ?? DEFAULT_SETTINGS.maxTurns;
				const maxContextChars = userValues.maxContextChars ?? DEFAULT_SETTINGS.maxContextChars;
				const includeImages =
					userValues.includeImagePlaceholders ?? DEFAULT_SETTINGS.includeImagePlaceholders;
				const includeToolNames = userValues.includeToolNames ?? DEFAULT_SETTINGS.includeToolNames;
				const maxToolNames =
					userValues.maxToolNamesPerMessage ?? DEFAULT_SETTINGS.maxToolNamesPerMessage;
				const includeToolResults =
					userValues.includeToolResults ?? DEFAULT_SETTINGS.includeToolResults;
				const skipOnAbort = userValues.skipOnAbort ?? DEFAULT_SETTINGS.skipOnAbort;
				const lines = [
					`User settings · ${cleanLine(state.userSettingsFilePath)}`,
					"Changes save immediately; pressing Esc does not undo earlier changes.",
				];
				if (state.effective.overriddenByProject.length > 0) {
					lines.push(
						`Trusted project overrides currently win for: ${state.effective.overriddenByProject.join(", ")}.`,
					);
				}
				return {
					kind: "settings",
					title: "Prompt Suggestion Settings",
					lines,
					items: [
						{
							id: "enabled",
							label: "Enabled",
							description: "Show an inline ghost suggestion automatically after the agent settles.",
							currentValue: enabled ? "on" : "off",
							values: [...BOOLEAN_CHOICES],
							action: "set-enabled",
						},
						{
							id: "model",
							label: "Model",
							description: "Use the current session model (default) or pin a provider/model-id.",
							currentValue: userValues.model ? cleanLine(userValues.model) : CURRENT_MODEL_LABEL,
							action: "open-model",
						},
						{
							id: "minUserMessages",
							label: "Min user messages",
							description: "Minimum real user messages on the active branch before triggering.",
							currentValue: String(minUserMessages),
							values: ensureChoiceIncluded(MIN_USER_MESSAGE_CHOICES, String(minUserMessages)),
							action: "set-min-messages",
						},
						{
							id: "maxChars",
							label: "Target length (chars)",
							description:
								"Soft target passed into the built-in system prompt. Output is never truncated.",
							currentValue: String(maxChars),
							values: ensureChoiceIncluded(TARGET_CHAR_CHOICES, String(maxChars)),
							action: "set-max-chars",
						},
						{
							id: "maxOutputTokens",
							label: "Max output tokens",
							description: "Output token cap per request (includes model thinking tokens).",
							currentValue: String(maxOutputTokens),
							values: ensureChoiceIncluded(MAX_OUTPUT_TOKEN_CHOICES, String(maxOutputTokens)),
							action: "set-max-output-tokens",
						},
						{
							id: "maxTurns",
							label: "Context turns",
							description: "Most recent user turns collected in reverse chronological order.",
							currentValue: String(maxTurns),
							values: ensureChoiceIncluded(MAX_TURN_CHOICES, String(maxTurns)),
							action: "set-max-turns",
						},
						{
							id: "maxContextChars",
							label: "Context max chars",
							description: "Character budget accumulated newest-first across selected turns.",
							currentValue: String(maxContextChars),
							values: ensureChoiceIncluded(MAX_CONTEXT_CHAR_CHOICES, String(maxContextChars)),
							action: "set-max-context-chars",
						},
						{
							id: "includeImagePlaceholders",
							label: "Include image placeholders",
							description: "Keep short [Attached image] markers in the extracted transcript.",
							currentValue: includeImages ? "on" : "off",
							values: [...BOOLEAN_CHOICES],
							action: "set-include-images",
						},
						{
							id: "includeToolNames",
							label: "Include tool names",
							description: "Summarize unique tool call names on assistant turns.",
							currentValue: includeToolNames ? "on" : "off",
							values: [...BOOLEAN_CHOICES],
							action: "set-include-tool-names",
						},
						{
							id: "maxToolNamesPerMessage",
							label: "Max tool names / msg",
							description: "Unique tool names included per assistant message.",
							currentValue: String(maxToolNames),
							values: ensureChoiceIncluded(MAX_TOOL_NAME_CHOICES, String(maxToolNames)),
							action: "set-max-tool-names",
						},
						{
							id: "includeToolResults",
							label: "Include tool outputs",
							description: "Include raw toolResult content within the context character budget.",
							currentValue: includeToolResults ? "on" : "off",
							values: [...BOOLEAN_CHOICES],
							action: "set-include-tool-results",
						},
						{
							id: "skipOnAbort",
							label: "Skip when aborted",
							description: "Avoid generating a suggestion after an interrupted agent turn.",
							currentValue: skipOnAbort ? "on" : "off",
							values: [...BOOLEAN_CHOICES],
							action: "set-skip-abort",
						},
					],
				};
			},
			"invalid-settings": ({ state }) => ({
				kind: "detail",
				title: "Prompt Suggestion Settings · Read only",
				lines: [
					`Invalid user settings file. Fix ${cleanLine(state.userSettingsFilePath)} before saving.`,
					cleanLine(
						state.effective.user.kind === "invalid"
							? state.effective.user.reason
							: "The settings file is invalid.",
					),
				],
				hint: "back",
			}),
			model: ({ state }) => {
				const userModel =
					state.effective.user.kind === "loaded" ? state.effective.user.settings.model : undefined;
				const items = buildModelChoiceItems(ctx, userModel);
				return {
					kind: "choice",
					title: "Prompt Suggestion · Model",
					lines: [
						`Effective: ${formatModelSummary(state.effective.settings.model, state.resolvedModel)}`,
					],
					items,
					action: "select-model",
					currentItemId: userModel ?? CURRENT_MODEL_ID,
					initialItemId: userModel ?? CURRENT_MODEL_ID,
					enableSearch: true,
					hint: "back",
				};
			},
			prompt: ({ state }) => {
				const projectDisabled = !state.projectTrusted;
				const userLoaded = state.userPrompt.kind === "loaded";
				const projectLoaded = state.projectPrompt?.kind === "loaded";
				const lines = [
					`Active: ${formatPromptSummary(state.promptResolution)}`,
					`Project: ${formatPromptScopeLine(state.projectPromptFilePath, state.projectTrusted ? state.projectPrompt : undefined, !state.projectTrusted)}`,
					`User: ${formatPromptScopeLine(state.userPromptFilePath, state.userPrompt, false)}`,
				];
				return {
					kind: "actions",
					title: "Prompt Suggestion · System prompt",
					lines,
					items: [
						{
							id: "view",
							label: "View effective prompt",
							description: "Read the exact system prompt currently sent for suggestions",
							to: "view-prompt",
						},
						{
							id: "edit-user",
							label: "Edit user prompt…",
							description: "Open the editor for ~/.pi/agent/system-prompts/prompt-suggestion.md",
							action: "edit-user-prompt",
						},
						{
							id: "edit-project",
							label: "Edit project prompt…",
							description: "Open the editor for <cwd>/.pi/system-prompts/prompt-suggestion.md",
							action: "edit-project-prompt",
							disabled: projectDisabled,
							disabledReason: "Trust this project before writing project-scoped prompts",
						},
						{
							id: "reset-user",
							label: "Reset user prompt",
							description: "Delete the user prompt override file",
							action: "reset-user-prompt",
							disabled: !userLoaded,
							disabledReason: "No user prompt override file is active",
						},
						{
							id: "reset-project",
							label: "Reset project prompt",
							description: "Delete the project prompt override file",
							action: "reset-project-prompt",
							disabled: projectDisabled || !projectLoaded,
							disabledReason: projectDisabled
								? "Trust this project to manage project-scoped prompts"
								: "No project prompt override file is active",
						},
					],
					hint: "back",
				};
			},
			"view-prompt": ({ state }) => ({
				kind: "review",
				title: "Prompt Suggestion · Effective prompt",
				lines: [`Source: ${formatPromptSummary(state.promptResolution)}`],
				content:
					state.promptResolution.prompt?.text ??
					buildDefaultSystemPrompt(state.effective.settings.maxChars),
				format: { kind: "markdown" },
				viewportSize: "adaptive",
				enableSearch: true,
				hint: "back",
			}),
			status: ({ state }) => {
				const { settings, user, project, overriddenByProject, warnings } = state.effective;
				const lines = [
					`Enabled: ${settings.enabled ? "on" : "off"}`,
					`Min user messages: ${settings.minUserMessages} (current branch: ${state.branchUserMessages})`,
					`Target length (prompt-guided): ${settings.maxChars} chars (no hard truncation)`,
					`Max output tokens: ${settings.maxOutputTokens}`,
					`Context window: last ${settings.maxTurns} turns (newest-first) · ${settings.maxContextChars} chars`,
					`Context details: images=${settings.includeImagePlaceholders ? "on" : "off"}, toolNames=${settings.includeToolNames ? `on (max ${settings.maxToolNamesPerMessage}/msg)` : "off"}, toolOutputs=${settings.includeToolResults ? "on" : "off"}`,
					`Skip when aborted: ${settings.skipOnAbort ? "on" : "off"}`,
					`Model: ${formatModelSummary(settings.model, state.resolvedModel)}`,
					`User settings: ${formatSettingsStatus(user)}`,
					`Project settings: ${state.projectTrusted && project ? formatSettingsStatus(project) : "ignored (project untrusted)"}`,
					...(overriddenByProject.length > 0
						? [`Project-overridden keys: ${overriddenByProject.join(", ")}`]
						: []),
					`Active prompt: ${formatPromptSummary(state.promptResolution)}`,
					`Project prompt: ${formatPromptScopeLine(state.projectPromptFilePath, state.projectTrusted ? state.projectPrompt : undefined, !state.projectTrusted)}`,
					`User prompt: ${formatPromptScopeLine(state.userPromptFilePath, state.userPrompt, false)}`,
				];
				for (const warning of [...warnings, ...state.promptResolution.errors]) {
					lines.push(`Warning: ${cleanLine(warning)}`);
				}
				const modelWarning = state.resolvedModel.warning ?? state.lastModelWarning;
				if (modelWarning) lines.push(`Model note: ${cleanLine(modelWarning)}`);
				return {
					kind: "detail",
					title: "Prompt Suggestion · Status",
					lines,
					hint: "back",
				};
			},
			help: () => ({
				kind: "detail",
				title: "Prompt Suggestion · Help",
				lines: [
					"Runs silently in the background once the agent settles and the active branch meets minUserMessages (default: 2). Uses the current session model by default unless a specific model is pinned.",
					"Context is selected newest-first up to maxTurns (default: 10) and maxContextChars (default: 100000), then formatted chronologically for the request. Length is steered via the system prompt (default target: 200 chars) without truncating model output.",
					"Accept ghost text in an empty editor with Tab (tui.input.tab) or cursorRight (default: → or Ctrl+F). Full text is inserted without submitting so you can edit or undo it.",
					"Typing or pasting temporarily hides the ghost text; deleting your draft back to an empty editor restores it. Press Esc (app.interrupt) while the editor is empty to dismiss it for the current turn and restore empty-line Tab file completion.",
					"Prompt override files follow <cwd>/.pi/system-prompts/prompt-suggestion.md (trusted projects) then <agentDir>/system-prompts/prompt-suggestion.md. Saving an empty editor removes the override file.",
					"Settings changes persist immediately to the user JSON file; pressing Esc closes the menu without undoing earlier saved changes.",
				],
				hint: "back",
			}),
		},
		actions: {
			generate: async () => {
				selectedAction = "generate";
				return { kind: "close" };
			},
			clear: async () => {
				selectedAction = "clear";
				return { kind: "close" };
			},
			"set-enabled": async ({ value, signal }) =>
				applyBooleanSetting("enabled", value, "Prompt suggestions", signal),
			"open-model": async () => ({ kind: "to", screen: "model" }),
			"select-model": async ({ itemId, signal }) => {
				const patch: PromptSuggestionSettingsPatch =
					itemId === CURRENT_MODEL_ID ? { model: undefined } : { model: itemId };
				const label = itemId === CURRENT_MODEL_ID ? CURRENT_MODEL_LABEL : itemId;
				const outcome = await applyUserPatch(patch, `Prompt suggestion model: ${label}.`, signal);
				return outcome.kind === "stay" ? { kind: "back" } : outcome;
			},
			"set-min-messages": async ({ value, signal }) =>
				applyIntegerSetting(
					"minUserMessages",
					value,
					"Prompt suggestion min user messages",
					signal,
				),
			"set-max-chars": async ({ value, signal }) =>
				applyIntegerSetting("maxChars", value, "Prompt suggestion target length (chars)", signal),
			"set-max-output-tokens": async ({ value, signal }) =>
				applyIntegerSetting(
					"maxOutputTokens",
					value,
					"Prompt suggestion max output tokens",
					signal,
				),
			"set-max-turns": async ({ value, signal }) =>
				applyIntegerSetting("maxTurns", value, "Prompt suggestion context turns", signal),
			"set-max-context-chars": async ({ value, signal }) =>
				applyIntegerSetting(
					"maxContextChars",
					value,
					"Prompt suggestion context max chars",
					signal,
				),
			"set-include-images": async ({ value, signal }) =>
				applyBooleanSetting(
					"includeImagePlaceholders",
					value,
					"Include image placeholders",
					signal,
				),
			"set-include-tool-names": async ({ value, signal }) =>
				applyBooleanSetting("includeToolNames", value, "Include tool names", signal),
			"set-max-tool-names": async ({ value, signal }) =>
				applyIntegerSetting(
					"maxToolNamesPerMessage",
					value,
					"Max tool names per assistant message",
					signal,
				),
			"set-include-tool-results": async ({ value, signal }) =>
				applyBooleanSetting("includeToolResults", value, "Include tool outputs", signal),
			"set-skip-abort": async ({ value, signal }) =>
				applyBooleanSetting("skipOnAbort", value, "Skip suggestion on abort", signal),
			"edit-user-prompt": async ({ state, signal }) => editPromptScope("user", state, signal),
			"edit-project-prompt": async ({ state, signal }) => {
				if (!state.projectTrusted) return { kind: "rejected" };
				return editPromptScope("project", state, signal);
			},
			"reset-user-prompt": async ({ state, signal }) =>
				resetPromptScope("user", state.userPromptFilePath, signal),
			"reset-project-prompt": async ({ state, signal }) => {
				if (!state.projectTrusted) return { kind: "rejected" };
				return resetPromptScope("project", state.projectPromptFilePath, signal);
			},
		},
	});

	const result = await runMenuPreservingEditor(ctx, (menuContext) =>
		runMenu(menuContext, menu, { getState: loadState, signal: ctx.signal }),
	);
	if (result.kind !== "closed" || result.reason !== "close") return "closed";
	return selectedAction;
}

/**
 * Snapshot and restore the live editor draft around `ctx.ui.custom()` so closing
 * the menu never drops unsent input on the host editor.
 */
async function runMenuPreservingEditor(
	ctx: ExtensionCommandContext,
	run: (menuContext: MenuContext) => Promise<RunMenuResult>,
): Promise<RunMenuResult> {
	let liveEditorText = ctx.ui.getEditorText();
	let completed = false;
	const ui = new Proxy(ctx.ui, {
		get(target, property) {
			if (property === "custom") {
				return <Value>(factory: CustomFactory<Value>, customOptions?: CustomOptions) =>
					target.custom<Value>(
						(tui, theme, keybindings, done) =>
							factory(tui, theme, keybindings, (value) => {
								try {
									liveEditorText = target.getEditorText();
								} catch {
									// Keep completion finite if session replacement invalidates the editor context.
								}
								completed = true;
								done(value);
							}),
						customOptions,
					);
			}
			const value = Reflect.get(target, property, target) as unknown;
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
	const result = await run({ mode: ctx.mode, hasUI: ctx.hasUI, ui });
	if (result.kind !== "stale" && completed) {
		try {
			if (ctx.ui.getEditorText() !== liveEditorText) ctx.ui.setEditorText(liveEditorText);
		} catch {
			// Avoid writing back into a replaced session editor.
		}
	}
	return result;
}

function buildModelChoiceItems(
	ctx: ExtensionCommandContext,
	configuredModel?: string,
): MenuChoiceItem[] {
	const items: MenuChoiceItem[] = [
		{
			id: CURRENT_MODEL_ID,
			label: CURRENT_MODEL_LABEL,
			description: "Always use the active session's main model",
			searchText: "current session default main",
		},
	];
	const seen = new Set<string>([CURRENT_MODEL_ID]);
	const models = [...ctx.modelRegistry.getAll()].sort((left, right) => {
		const leftAuth = ctx.modelRegistry.hasConfiguredAuth(left) ? 0 : 1;
		const rightAuth = ctx.modelRegistry.hasConfiguredAuth(right) ? 0 : 1;
		if (leftAuth !== rightAuth) return leftAuth - rightAuth;
		return `${left.provider}/${left.id}`.localeCompare(`${right.provider}/${right.id}`);
	});
	for (const model of models) {
		const id = `${model.provider}/${model.id}`;
		if (seen.has(id)) continue;
		seen.add(id);
		const hasAuth = ctx.modelRegistry.hasConfiguredAuth(model);
		items.push({
			id,
			label: cleanLine(id),
			description: model.name && model.name !== model.id ? cleanLine(model.name) : undefined,
			disabled: !hasAuth && id !== configuredModel,
			disabledReason: hasAuth ? undefined : "No credentials configured",
			searchText: `${model.provider} ${model.id} ${model.name ?? ""}`,
		});
	}
	if (configuredModel && !seen.has(configuredModel)) {
		items.push({
			id: configuredModel,
			label: cleanLine(configuredModel),
			description: "Configured model (not currently in registry)",
		});
	}
	return items;
}

function ensureChoiceIncluded(choices: readonly string[], current: string): string[] {
	return choices.includes(current)
		? [...choices]
		: [...choices, current].sort((left, right) => Number(left) - Number(right));
}

export function formatModelSummary(
	configuredModel: string | undefined,
	resolved: ResolvedSuggestionModel,
): string {
	const resolvedLabel = resolved.model
		? cleanLine(`${resolved.model.provider}/${resolved.model.id}`)
		: "none available";
	if (configuredModel) {
		const cleanConfigured = cleanLine(configuredModel);
		return resolved.source === "configured"
			? cleanConfigured
			: `${cleanConfigured} (fallback: ${resolvedLabel})`;
	}
	return `current (${resolvedLabel})`;
}

export function formatPromptSummary(resolution: PromptFileResolution): string {
	if (!resolution.prompt) return "built-in default";
	return `${resolution.prompt.scope} override (${cleanLine(resolution.prompt.path)})`;
}

function formatPromptScopeLine(
	path: string,
	result: ScopePromptReadResult | undefined,
	untrusted: boolean,
): string {
	const safePath = cleanLine(path);
	if (untrusted) return `ignored — project untrusted (${safePath})`;
	if (!result || result.kind === "missing") return `not set (${safePath})`;
	if (result.kind === "error") return `unreadable: ${cleanLine(result.reason)} (${safePath})`;
	return `active (${result.text.length} chars, ${safePath})`;
}

function formatSettingsStatus(result: SettingsFileLoadResult): string {
	const safePath = cleanLine(result.path);
	if (result.kind === "missing") return `not set (${safePath})`;
	if (result.kind === "invalid") return `invalid: ${cleanLine(result.reason)} (${safePath})`;
	return `loaded (${safePath})`;
}

function truncatePreview(text: string, maxChars: number): string {
	const cleaned = cleanLine(text);
	return cleaned.length <= maxChars ? cleaned : `${cleaned.slice(0, maxChars - 1)}…`;
}

function cleanLine(text: string): string {
	return sanitizeTerminalText(text).replace(/\s+/gu, " ").trim();
}

function notifySafely(
	ctx: ExtensionCommandContext,
	message: string,
	level: Parameters<ExtensionCommandContext["ui"]["notify"]>[1],
): void {
	try {
		ctx.ui.notify(cleanLine(message), level);
	} catch {
		// Context may be replaced after an asynchronous write succeeds.
	}
}

function formatError(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
