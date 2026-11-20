import {
	type Api,
	clampThinkingLevel,
	getSupportedThinkingLevels,
	type Model,
	normalizeContext,
	type ProviderHeaders,
} from "@earendil-works/pi-ai";
import type {
	ExtensionAPI,
	ExtensionCommandContext,
	ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import type { Component, TUI } from "@earendil-works/pi-tui";
import {
	BTW_WIDGET_KEY,
	BtwInlineCardComponent,
	type BtwInlineCardOptions,
	createBtwInputHandler,
} from "./inline-widget.js";
import { type BtwCommandMenuResult, showBtwCommandMenu } from "./menu.js";
import { type BtwSettings, parseBtwModelReference, readBtwSettings } from "./settings.js";
import {
	BTW_THINKING_LEVELS,
	type BtwThinkingLevel,
	type SideQuestionAuth,
	type StreamSimpleFunction,
	streamSideQuestion,
} from "./side-question.js";
import { sanitizeSingleLine } from "./text.js";

export {
	BTW_SETTINGS_FILE,
	type BtwSettings,
	type BtwSettingsLoadResult,
	normalizeBtwSettings,
	parseBtwModelReference,
	readBtwSettings,
} from "./settings.js";
export {
	BTW_THINKING_LEVELS,
	type BtwThinkingLevel,
	buildUserPrompt,
	streamSideQuestion,
} from "./side-question.js";
export { sanitizeMultiline, sanitizeSingleLine } from "./text.js";

const MAX_CONTEXT_CHARS = 40_000;

type BtwModelRegistry = Pick<
	ExtensionCommandContext["modelRegistry"],
	"find" | "getApiKeyAndHeaders"
>;

type BtwProviderRegistry = Pick<ExtensionCommandContext["modelRegistry"], "getProvider">;

export function createModelRegistryStreamSimple(
	modelRegistry: BtwProviderRegistry,
): StreamSimpleFunction {
	return (model, context, options) => {
		const provider = modelRegistry.getProvider(model.provider);
		if (!provider) throw new Error(`No provider registered for model provider: ${model.provider}`);
		return provider.streamSimple(model, normalizeContext(context), options);
	};
}

interface ResolveBtwModelOptions {
	settings: BtwSettings;
	currentModel: Model<Api> | undefined;
	modelRegistry: BtwModelRegistry;
	warn?: (message: string) => void;
}

export interface ResolvedBtwModel {
	model: Model<Api>;
	auth: SideQuestionAuth;
}

export async function resolveBtwModel({
	settings,
	currentModel,
	modelRegistry,
	warn,
}: ResolveBtwModelOptions): Promise<ResolvedBtwModel | undefined> {
	const reportWarning = (message: string) => warn?.(sanitizeSingleLine(message));
	if (settings.model) {
		const fallback = currentModel
			? `${currentModel.provider}/${currentModel.id}`
			: "the current model";
		const reference = parseBtwModelReference(settings.model);
		if (!reference) {
			reportWarning(`pi-btw model ${settings.model} is invalid; falling back to ${fallback}.`);
			return resolveBtwModel({ settings: {}, currentModel, modelRegistry, warn: reportWarning });
		}
		const configuredModel = modelRegistry.find(reference.provider, reference.modelId);
		if (!configuredModel) {
			reportWarning(`pi-btw model ${settings.model} was not found; falling back to ${fallback}.`);
		} else {
			const sameAsCurrent =
				configuredModel === currentModel ||
				(configuredModel.provider === currentModel?.provider &&
					configuredModel.id === currentModel.id);
			const fallbackAction = sameAsCurrent
				? "no distinct current model is available"
				: `falling back to ${fallback}`;
			try {
				const auth = await modelRegistry.getApiKeyAndHeaders(configuredModel);
				if (auth.ok && hasRequestAuth(auth)) return { model: configuredModel, auth };
				const reason = auth.ok ? "has no request credentials" : auth.error;
				reportWarning(
					`pi-btw model ${settings.model} is unavailable (${reason}); ${fallbackAction}.`,
				);
			} catch (error: unknown) {
				reportWarning(
					`pi-btw model ${settings.model} credentials failed (${formatError(error)}); ${fallbackAction}.`,
				);
			}
			if (sameAsCurrent) return undefined;
		}
	}

	if (!currentModel) return undefined;
	try {
		const auth = await modelRegistry.getApiKeyAndHeaders(currentModel);
		if (auth.ok && hasRequestAuth(auth)) return { model: currentModel, auth };
	} catch {
		// The caller reports the final lack of an available model.
	}
	return undefined;
}

function hasRequestAuth(auth: SideQuestionAuth): boolean {
	return Boolean(
		auth.apiKey ||
			providerHeadersHaveValue(auth.headers) ||
			(auth.env && Object.keys(auth.env).length > 0),
	);
}

function providerHeadersHaveValue(headers: ProviderHeaders | undefined): boolean {
	return headers !== undefined && Object.values(headers).some((value) => value !== null);
}

interface LoadBtwThinkingLevelOptions {
	settingsPath?: string;
	warn?: (message: string) => void;
}

export async function loadBtwThinkingLevel(
	currentThinkingLevel: BtwThinkingLevel,
	options: LoadBtwThinkingLevelOptions = {},
): Promise<BtwThinkingLevel> {
	const settings = await readBtwSettings(options.settingsPath);
	if (settings.kind === "missing") return currentThinkingLevel;
	if (settings.kind === "loaded") {
		return settings.settings.thinkingLevel ?? currentThinkingLevel;
	}

	options.warn?.(
		sanitizeSingleLine(
			`pi-btw settings ignored: ${settings.reason}; expected optional model "provider/model-id" and omitted thinkingLevel for Same as main thread or thinkingLevel "${BTW_THINKING_LEVELS.join('" | "')}". Using current Pi thinking level.`,
		),
	);
	return currentThinkingLevel;
}

export interface BtwExtensionDependencies {
	showCommandMenu?: (
		pi: ExtensionAPI,
		ctx: ExtensionCommandContext,
		hasActiveCard: boolean,
	) => Promise<BtwCommandMenuResult>;
	loadSettings?: (ctx: ExtensionCommandContext) => Promise<BtwSettings>;
	resolveModel?: (
		settings: BtwSettings,
		ctx: ExtensionCommandContext,
		warn: (message: string) => void,
	) => Promise<ResolvedBtwModel | undefined>;
	streamQuestion?: typeof streamSideQuestion;
	widgetOptions?: BtwInlineCardOptions;
	onTaskCreated?: (task: Promise<void>) => void;
}

interface ActiveBtwState {
	generation: number;
	controller: AbortController;
	card: BtwInlineCardComponent | undefined;
	tui: TUI | undefined;
	initialFocused: Component | null | undefined;
	unsubscribeInput: (() => void) | undefined;
	clearWidget: () => void;
}

export default function btw(pi: ExtensionAPI, dependencies: BtwExtensionDependencies = {}) {
	const showCommandMenu = dependencies.showCommandMenu ?? showCommandMenuForBtw;
	const loadSettings = dependencies.loadSettings ?? loadSettingsForCommand;
	const resolveModel =
		dependencies.resolveModel ??
		((settings, ctx, warn) =>
			resolveBtwModel({
				settings,
				currentModel: ctx.model,
				modelRegistry: ctx.modelRegistry,
				warn,
			}));
	const streamQuestion = dependencies.streamQuestion ?? streamSideQuestion;

	let generation = 0;
	let active: ActiveBtwState | undefined;

	const clearActive = (fallbackCtx?: ExtensionContext) => {
		generation += 1;
		const current = active;
		active = undefined;
		if (!current) {
			if (fallbackCtx?.mode === "tui") {
				try {
					fallbackCtx.ui.setWidget(BTW_WIDGET_KEY, undefined);
				} catch {
					// Ignore stale context cleanup errors.
				}
			}
			return;
		}
		current.controller.abort();
		try {
			current.unsubscribeInput?.();
		} catch {
			// Ignore listener cleanup errors during teardown.
		}
		try {
			current.card?.dispose();
		} catch {
			// Ignore component disposal errors during teardown.
		}
		current.clearWidget();
	};

	const launchQuestion = (question: string, ctx: ExtensionCommandContext): void => {
		clearActive();
		generation += 1;
		const myGeneration = generation;
		const controller = new AbortController();
		const conversationContext = buildConversationContext(ctx.sessionManager.getBranch());
		const sessionId = readBtwSessionId(ctx);

		const state: ActiveBtwState = {
			generation: myGeneration,
			controller,
			card: undefined,
			tui: undefined,
			initialFocused: undefined,
			unsubscribeInput: undefined,
			clearWidget: () => {
				try {
					ctx.ui.setWidget(BTW_WIDGET_KEY, undefined);
				} catch {
					// A replaced session owns a different UI and must not throw on stale cleanup.
				}
			},
		};
		active = state;

		ctx.ui.setWidget(
			BTW_WIDGET_KEY,
			(tui, theme) => {
				const card = new BtwInlineCardComponent(
					tui,
					theme,
					{
						question,
						status: "loading",
						loadingLabel: "Resolving model…",
						answer: "",
					},
					dependencies.widgetOptions,
				);
				state.tui = tui;
				state.card = card;
				state.initialFocused = !tui.hasOverlay() ? readFocusedComponent(tui) : undefined;
				return {
					render: (width) => card.render(width),
					invalidate: () => card.invalidate(),
					dispose: () => {
						card.dispose();
						if (active === state) {
							clearActive();
						}
					},
				};
			},
			{ placement: "aboveEditor" },
		);

		if (typeof ctx.ui.onTerminalInput === "function") {
			state.unsubscribeInput = ctx.ui.onTerminalInput(
				createBtwInputHandler({
					getCard: () => (active === state ? state.card : undefined),
					getEditorText: () => ctx.ui.getEditorText(),
					isOverlayOpen: () => state.tui?.hasOverlay?.() ?? false,
					isExpectedFocus: () => {
						if (!state.tui || state.initialFocused === undefined || state.initialFocused === null) {
							return true;
						}
						const currentFocus = readFocusedComponent(state.tui);
						return currentFocus === undefined || currentFocus === state.initialFocused;
					},
					onCancel: () => {
						if (active === state) clearActive();
					},
					onDismiss: () => {
						if (active === state) clearActive();
					},
				}),
			);
		}

		const isCurrent = () =>
			active === state && generation === myGeneration && !controller.signal.aborted;

		const task = (async () => {
			try {
				const settings = await loadSettings(ctx);
				if (!isCurrent()) return;

				const selected = await resolveModel(settings, ctx, (message) => {
					if (isCurrent()) notifySafely(ctx, message, "warning");
				});
				if (!isCurrent()) return;
				if (!selected) {
					state.card?.update({
						status: "error",
						error: "No available model for /btw.",
					});
					return;
				}

				const thinkingLevel = clampThinkingLevel(
					selected.model,
					settings.thinkingLevel ?? pi.getThinkingLevel(),
				);
				state.card?.update({
					status: "loading",
					loadingLabel: "Answering…",
				});

				const result = await streamQuestion({
					model: selected.model,
					question,
					conversationContext,
					thinkingLevel,
					auth: selected.auth,
					signal: controller.signal,
					streamSimple: createModelRegistryStreamSimple(ctx.modelRegistry),
					sessionId,
					onThinking: () => {
						if (!isCurrent()) return;
						state.card?.update({ status: "loading", loadingLabel: "Thinking…" });
					},
					onText: (text) => {
						if (!isCurrent()) return;
						state.card?.update({ status: "streaming", answer: text });
					},
				});
				if (!isCurrent()) return;

				if (result.kind === "aborted") {
					clearActive();
					return;
				}
				if (result.kind === "error") {
					state.card?.update({ status: "error", error: result.message });
					return;
				}
				state.card?.update({ status: "done", answer: result.answer });
			} catch (error: unknown) {
				if (!isCurrent()) return;
				state.card?.update({ status: "error", error: formatError(error) });
			}
		})();

		dependencies.onTaskCreated?.(task);
	};

	pi.on("session_start", (_event, ctx) => {
		clearActive(ctx);
	});

	pi.on("session_shutdown", (_event, ctx) => {
		clearActive(ctx);
	});

	pi.registerCommand("btw", {
		description: "Ask a quick side question in an inline card without changing the main chat",
		handler: async (args, ctx) => {
			const question = args.trim();
			if (ctx.mode !== "tui") {
				ctx.ui.notify("/btw requires interactive TUI mode", "error");
				return;
			}

			if (question) {
				launchQuestion(question, ctx);
				return;
			}

			const choice = await showCommandMenu(pi, ctx, active !== undefined);
			if (choice === "closed") return;
			if (choice === "dismiss") {
				clearActive(ctx);
				return;
			}

			const prompted = await ctx.ui.input("Ask a quick side question (/btw)", "Question…");
			const nextQuestion = prompted?.trim();
			if (!nextQuestion) return;
			launchQuestion(nextQuestion, ctx);
		},
	});
}

async function showCommandMenuForBtw(
	pi: ExtensionAPI,
	ctx: ExtensionCommandContext,
	hasActiveCard: boolean,
): Promise<BtwCommandMenuResult> {
	const currentModel = ctx.model;
	const availableModels = ctx.modelRegistry.getAll();
	const currentThinkingLevel = pi.getThinkingLevel();
	const loaded = await readBtwSettings();
	const settings = loaded.kind === "loaded" ? loaded.settings : {};
	const configured = settings.model ? parseBtwModelReference(settings.model) : undefined;
	const configuredModel = configured
		? availableModels.find(
				(model) => model.provider === configured.provider && model.id === configured.modelId,
			)
		: undefined;
	const model = configuredModel ?? currentModel;
	return showBtwCommandMenu(ctx, {
		currentModelLabel: currentModel ? `${currentModel.provider}/${currentModel.id}` : undefined,
		currentThinkingLevel,
		availableThinkingLevels: model ? getSupportedThinkingLevels(model) : BTW_THINKING_LEVELS,
		hasActiveCard,
	});
}

async function loadSettingsForCommand(ctx: ExtensionCommandContext): Promise<BtwSettings> {
	const settingsResult = await readBtwSettings();
	if (settingsResult.kind === "loaded") return settingsResult.settings;
	if (settingsResult.kind === "invalid") {
		notifySafely(ctx, `pi-btw settings ignored: ${settingsResult.reason}`, "warning");
	}
	return {};
}

function readFocusedComponent(tui: TUI): Component | null | undefined {
	const candidate = tui as TUI & { getFocusedComponent?: () => Component | null };
	return typeof candidate.getFocusedComponent === "function"
		? candidate.getFocusedComponent()
		: undefined;
}

function readBtwSessionId(ctx: ExtensionCommandContext): string | undefined {
	const getSessionId = ctx.sessionManager.getSessionId;
	if (typeof getSessionId !== "function") return undefined;
	const sessionId = getSessionId.call(ctx.sessionManager);
	return sessionId.length > 0 ? sessionId : undefined;
}

function notifySafely(
	ctx: ExtensionCommandContext,
	message: string,
	level: Parameters<ExtensionCommandContext["ui"]["notify"]>[1],
): void {
	try {
		ctx.ui.notify(sanitizeSingleLine(message), level);
	} catch {
		// Async command continuations may finish after their ExtensionContext is replaced.
	}
}

function formatError(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

type MessageContentBlock = {
	type?: string;
	text?: string;
	name?: string;
	arguments?: unknown;
	result?: unknown;
};

type SessionMessage = {
	role?: string;
	content?: unknown;
	stopReason?: string;
};

type SessionEntry = {
	type: string;
	message?: SessionMessage;
};

export function buildConversationContext(entries: readonly SessionEntry[]) {
	const sections: string[] = [];

	for (const entry of entries) {
		if (entry.type !== "message" || !entry.message?.role) continue;

		const role = entry.message.role;
		if (role !== "user" && role !== "assistant") continue;

		const contentLines = extractContentLines(entry.message.content);
		if (contentLines.length === 0) continue;

		const label = role === "user" ? "User" : "Assistant";
		const status =
			entry.message.stopReason && entry.message.stopReason !== "stop"
				? ` (${entry.message.stopReason})`
				: "";
		sections.push(`${label}${status}: ${contentLines.join("\n")}`);
	}

	return truncateFromStart(sections.join("\n\n"), MAX_CONTEXT_CHARS);
}

function extractContentLines(content: unknown): string[] {
	if (typeof content === "string") return [content.trim()].filter(Boolean);
	if (!Array.isArray(content)) return [];

	const lines: string[] = [];
	for (const part of content) {
		if (!part || typeof part !== "object") continue;
		const block = part as MessageContentBlock;
		if (block.type === "text" && typeof block.text === "string") {
			lines.push(block.text.trim());
		} else if (block.type === "toolCall" && typeof block.name === "string") {
			lines.push(`Tool call: ${block.name}(${formatJson(block.arguments)})`);
		} else if (block.type === "toolResult" && typeof block.name === "string") {
			lines.push(`Tool result from ${block.name}: ${formatJson(block.result)}`);
		}
	}
	return lines.filter(Boolean);
}

function formatJson(value: unknown) {
	if (value === undefined) return "";
	try {
		return JSON.stringify(value);
	} catch {
		return String(value);
	}
}

function truncateFromStart(text: string, maxChars: number) {
	if (text.length <= maxChars) return text;
	return `[Earlier context omitted; showing the last ${maxChars} characters.]\n${text.slice(-maxChars)}`;
}
