import { type Api, type Context, clampThinkingLevel, type Model } from "@earendil-works/pi-ai";
import { sanitizeTerminalText } from "@narumitw/pi-tui-kit/terminal-text";
import { extractTextContent } from "./context.js";
import {
	DEFAULT_MAX_OUTPUT_TOKENS,
	DEFAULT_MAX_SUGGESTION_CHARS,
	parseModelReference,
} from "./settings.js";

export const DEFAULT_GENERATION_TIMEOUT_MS = 30_000;

const GRAPHEME_SEGMENTER = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const WHOLE_CODE_FENCE_REGEX = /^```[a-z0-9_-]*\n([\s\S]*?)\n```$/iu;
const EMPTY_SENTINEL_REGEX =
	/^(?:none|n\/a|null|nothing|no\s+follow[- ]?up|无|无需|没有|不需要|暂无)[.。!！]?$/iu;

/** Split text into user-perceived grapheme clusters. */
export function segmentGraphemes(text: string): string[] {
	return [...GRAPHEME_SEGMENTER.segment(text)].map((entry) => entry.segment);
}

/** Build the built-in system prompt embedding the configured soft target character length. */
export function buildDefaultSystemPrompt(maxChars = DEFAULT_MAX_SUGGESTION_CHARS): string {
	return `You suggest the single most helpful next message the user is likely to send so they can immediately continue their work after the assistant finishes.

RULES:
1. Voice: Write strictly from the user's first-person perspective as a ready-to-send prompt (for example, ask to implement the proposed change, run a specific check, fix an open issue, answer the assistant's direct question, or review/commit the diff).
2. Continuity: Base the suggestion strictly on the active conversation—especially the assistant's latest reply, open decisions, pending checks, or obvious next workflow step. Do not invent file paths, errors, or tasks not grounded in the context.
3. Actionability: Prefer one concrete, focused instruction that moves work forward instead of vague praise or generic remarks.
4. Length: Keep the suggestion concise and direct—at most ${maxChars} characters on a single line—without truncating the essential instruction needed to continue working.
5. Language: Match the primary language used by the user.
6. Format: Return ONLY the raw prompt text. Do not include quotes, prefixes such as "Suggestion:", bullet markers, markdown formatting, code fences, explanations, or multiple options.
7. Silence: If the task is completely wrapped up with no natural next action, return exactly NONE.`;
}

export const DEFAULT_SYSTEM_PROMPT = buildDefaultSystemPrompt(DEFAULT_MAX_SUGGESTION_CHARS);

export interface SuggestionModelRegistry {
	find(provider: string, modelId: string): Model<Api> | undefined;
	hasConfiguredAuth(model: Model<Api>): boolean;
}

export interface SuggestionStreamRegistry {
	streamSimple(
		model: Model<Api>,
		context: Context,
		options?: {
			maxTokens?: number;
			reasoning?: ReturnType<typeof clampThinkingLevel>;
			signal?: AbortSignal;
		},
	): { result(): Promise<{ role?: string; content?: unknown; stopReason?: string }> };
}

export interface ResolveSuggestionModelOptions {
	configuredModel?: string;
	currentModel?: Model<Api>;
	modelRegistry: SuggestionModelRegistry;
}

export type ModelResolutionSource = "configured" | "current";

export interface ResolvedSuggestionModel {
	model?: Model<Api>;
	source?: ModelResolutionSource;
	warning?: string;
}

/**
 * Resolve the model used for background next-prompt suggestions.
 *
 * Uses an explicit `provider/model-id` override when configured and authenticated;
 * otherwise uses the active session's main model directly.
 */
export function resolveSuggestionModel(
	options: ResolveSuggestionModelOptions,
): ResolvedSuggestionModel {
	const { configuredModel, currentModel, modelRegistry } = options;
	let warning: string | undefined;

	if (configuredModel) {
		const parsed = parseModelReference(configuredModel);
		if (!parsed) {
			warning = `Configured model "${configuredModel}" is invalid; falling back to the current session model.`;
		} else {
			const match = modelRegistry.find(parsed.provider, parsed.modelId);
			if (!match) {
				warning = `Configured model "${configuredModel}" was not found; falling back to the current session model.`;
			} else if (!modelRegistry.hasConfiguredAuth(match)) {
				warning = `Configured model "${configuredModel}" has no configured credentials; falling back to the current session model.`;
			} else {
				return { model: match, source: "configured" };
			}
		}
	}

	if (currentModel && modelRegistry.hasConfiguredAuth(currentModel)) {
		return { model: currentModel, source: "current", warning };
	}

	if (currentModel) {
		return {
			warning:
				warning ??
				`Current session model "${currentModel.provider}/${currentModel.id}" has no configured credentials for prompt suggestions.`,
		};
	}

	return {
		warning: warning ?? "No active session model is available for prompt suggestions.",
	};
}

/**
 * Normalize raw model output without truncating text or dropping additional lines.
 *
 * Only strips an outer wrapping code fence (when the entire reply is one fence), removes
 * terminal escape/control/bidi sequences line by line for safe display, and treats explicit
 * silence sentinels such as `NONE` as no suggestion. Length is steered via the system prompt.
 */
export function cleanSuggestion(raw: string): string | undefined {
	let text = raw.replace(/\r\n/g, "\n").replace(/\r/g, "\n").trim();
	if (!text) return undefined;

	const fenced = WHOLE_CODE_FENCE_REGEX.exec(text);
	const inner = fenced?.[1];
	if (inner !== undefined && !inner.includes("```")) {
		text = inner.trim();
	}

	text = text
		.split("\n")
		.map((line) => sanitizeTerminalText(line))
		.join("\n")
		.trim();
	if (!text || EMPTY_SENTINEL_REGEX.test(text)) return undefined;
	return text;
}

export interface GenerateSuggestionOptions {
	model: Model<Api>;
	modelRegistry: SuggestionStreamRegistry;
	conversationContext: string;
	systemPrompt?: string;
	maxChars?: number;
	maxOutputTokens?: number;
	signal?: AbortSignal;
	timeoutMs?: number;
}

/**
 * Request a single background follow-up suggestion without altering the main session context.
 */
export async function generateSuggestion(
	options: GenerateSuggestionOptions,
): Promise<string | undefined> {
	if (!options.conversationContext.trim() || options.signal?.aborted) return undefined;

	const maxChars = options.maxChars ?? DEFAULT_MAX_SUGGESTION_CHARS;
	const maxOutputTokens = options.maxOutputTokens ?? DEFAULT_MAX_OUTPUT_TOKENS;
	const timeoutMs = options.timeoutMs ?? DEFAULT_GENERATION_TIMEOUT_MS;
	const requestController = new AbortController();
	const onAbort = () => requestController.abort(options.signal?.reason);
	options.signal?.addEventListener("abort", onAbort, { once: true });
	const timer =
		timeoutMs > 0
			? setTimeout(
					() => requestController.abort(new Error("prompt suggestion timed out")),
					timeoutMs,
				)
			: undefined;
	timer?.unref?.();

	try {
		const reasoning = clampThinkingLevel(options.model, "off");
		const customPrompt = options.systemPrompt?.trim();
		const context: Context = {
			systemPrompt: customPrompt || buildDefaultSystemPrompt(maxChars),
			messages: [
				{
					role: "user",
					content:
						"Based on the conversation below, provide the user's single best next follow-up prompt so they can continue working, or respond with NONE.\n\n" +
						options.conversationContext,
					timestamp: Date.now(),
				},
			],
		};
		const stream = options.modelRegistry.streamSimple(options.model, context, {
			maxTokens: maxOutputTokens,
			reasoning,
			signal: requestController.signal,
		});
		const response = await stream.result();
		if (requestController.signal.aborted || !response) return undefined;
		if (response.stopReason === "aborted" || response.stopReason === "error") return undefined;
		const rawText = extractTextContent(response.content);
		return cleanSuggestion(rawText);
	} catch {
		return undefined;
	} finally {
		if (timer !== undefined) clearTimeout(timer);
		options.signal?.removeEventListener("abort", onAbort);
	}
}
