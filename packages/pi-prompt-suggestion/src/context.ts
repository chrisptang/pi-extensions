import type { SessionEntry, SessionMessageEntry } from "@earendil-works/pi-coding-agent";
import {
	DEFAULT_MAX_CONTEXT_CHARS,
	DEFAULT_MAX_CONTEXT_TURNS,
	DEFAULT_MAX_TOOL_NAMES_PER_MESSAGE,
} from "./settings.js";

export interface BranchConversationSnapshot {
	/** Count of non-empty real user messages (text or image) on the active branch. */
	userMessageCount: number;
	/** Stop reason of the latest assistant message on the active branch, if any. */
	lastAssistantStopReason?: string;
	/** Conversation transcript selected newest-first within turn/character budgets and ordered chronologically. */
	contextText: string;
}

export interface ExtractBranchOptions {
	maxTurns?: number;
	maxContextChars?: number;
	includeImagePlaceholders?: boolean;
	includeToolNames?: boolean;
	maxToolNamesPerMessage?: number;
	includeToolResults?: boolean;
}

interface ExtractedMessage {
	role: "user" | "assistant" | "toolResult";
	label: string;
	text: string;
}

interface ContentBlockLike {
	type?: unknown;
	text?: unknown;
	name?: unknown;
}

/**
 * Extract plain text from a Pi message payload.
 */
export function extractTextContent(content: unknown): string {
	if (typeof content === "string") return content.trim();
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const block of content) {
		if (!block || typeof block !== "object") continue;
		const record = block as ContentBlockLike;
		if (record.type === "text" && typeof record.text === "string") {
			const trimmed = record.text.trim();
			if (trimmed) parts.push(trimmed);
		}
	}
	return parts.join("\n").trim();
}

/**
 * Inspect entries from `sessionManager.getBranch()`, walking newest-first to retain up to
 * `maxTurns` recent user turns within `maxContextChars` total characters.
 *
 * Reading the active branch excludes abandoned `/tree` paths so user-message counts
 * and transcript context reflect the current conversation.
 */
export function extractBranchConversation(
	entries: readonly SessionEntry[],
	options: ExtractBranchOptions = {},
): BranchConversationSnapshot {
	const maxTurns = options.maxTurns ?? DEFAULT_MAX_CONTEXT_TURNS;
	const maxContextChars = options.maxContextChars ?? DEFAULT_MAX_CONTEXT_CHARS;
	const includeImagePlaceholders = options.includeImagePlaceholders ?? true;
	const includeToolNames = options.includeToolNames ?? true;
	const maxToolNamesPerMessage =
		options.maxToolNamesPerMessage ?? DEFAULT_MAX_TOOL_NAMES_PER_MESSAGE;
	const includeToolResults = options.includeToolResults ?? false;

	let userMessageCount = 0;
	let lastAssistantStopReason: string | undefined;
	const messages: ExtractedMessage[] = [];

	for (const entry of entries) {
		if (entry.type !== "message") continue;
		const message = (entry as SessionMessageEntry).message as {
			role?: string;
			content?: unknown;
			stopReason?: string;
			toolName?: string;
		};
		if (message.role === "user") {
			const hasContent = hasTextOrImageContent(message.content);
			if (!hasContent) continue;
			userMessageCount += 1;
			const summary = formatTextWithOptionalImages(message.content, includeImagePlaceholders);
			if (!summary) continue;
			messages.push({ role: "user", label: "User", text: summary });
			continue;
		}
		if (message.role === "assistant") {
			if (typeof message.stopReason === "string") {
				lastAssistantStopReason = message.stopReason;
			}
			const summary = formatAssistantMessage(
				message.content,
				includeToolNames,
				maxToolNamesPerMessage,
			);
			if (!summary) continue;
			const previous = messages.at(-1);
			if (previous?.role === "assistant") {
				previous.text = `${previous.text}\n${summary}`;
			} else {
				messages.push({ role: "assistant", label: "Assistant", text: summary });
			}
			continue;
		}
		if (message.role === "toolResult" && includeToolResults) {
			const summary = formatTextWithOptionalImages(message.content, includeImagePlaceholders);
			if (!summary) continue;
			const toolName = typeof message.toolName === "string" ? message.toolName.trim() : "";
			const label = toolName ? `Tool (${toolName})` : "Tool result";
			messages.push({ role: "toolResult", label, text: summary });
		}
	}

	if (messages.length === 0 || maxTurns <= 0 || maxContextChars <= 0) {
		return { userMessageCount, lastAssistantStopReason, contextText: "" };
	}

	// Walk in reverse chronological order so the newest turns and messages always win.
	const newestFirst: ExtractedMessage[] = [];
	let userTurnsTaken = 0;
	for (let index = messages.length - 1; index >= 0; index -= 1) {
		const item = messages[index];
		if (!item) continue;
		if (userTurnsTaken >= maxTurns) break;
		if (item.role === "user") userTurnsTaken += 1;
		newestFirst.push(item);
	}

	const selectedReverse: string[] = [];
	let totalChars = 0;
	for (const item of newestFirst) {
		const block = `${item.label}: ${item.text}`;
		const separatorCost = selectedReverse.length > 0 ? 2 : 0;
		if (totalChars + separatorCost + block.length > maxContextChars) {
			if (selectedReverse.length === 0) {
				const sliceLimit = Math.max(1, maxContextChars - item.label.length - 3);
				selectedReverse.push(`${item.label}: …${item.text.slice(-sliceLimit)}`);
			}
			break;
		}
		selectedReverse.push(block);
		totalChars += separatorCost + block.length;
	}

	selectedReverse.reverse();
	return {
		userMessageCount,
		lastAssistantStopReason,
		contextText: selectedReverse.join("\n\n"),
	};
}

function hasTextOrImageContent(content: unknown): boolean {
	return extractTextContent(content).length > 0 || countImageBlocks(content) > 0;
}

function formatTextWithOptionalImages(content: unknown, includeImagePlaceholders: boolean): string {
	const text = extractTextContent(content);
	if (!includeImagePlaceholders) return text;
	const imageCount = countImageBlocks(content);
	const placeholder =
		imageCount === 1 ? "[Attached image]" : imageCount > 1 ? `[Attached ${imageCount} images]` : "";
	if (text && placeholder) return `${text}\n${placeholder}`;
	return text || placeholder;
}

function countImageBlocks(content: unknown): number {
	if (!Array.isArray(content)) return 0;
	let count = 0;
	for (const block of content) {
		if (block && typeof block === "object" && (block as ContentBlockLike).type === "image") {
			count += 1;
		}
	}
	return count;
}

function formatAssistantMessage(
	content: unknown,
	includeToolNames: boolean,
	maxToolNamesPerMessage: number,
): string {
	const text = extractTextContent(content);
	const toolNames = includeToolNames ? extractToolNames(content, maxToolNamesPerMessage) : [];
	const toolSummary = toolNames.length > 0 ? `[Tools called: ${toolNames.join(", ")}]` : "";
	if (text && toolSummary) return `${toolSummary}\n${text}`;
	return text || toolSummary;
}

function extractToolNames(content: unknown, limit: number): string[] {
	if (!Array.isArray(content) || limit <= 0) return [];
	const names: string[] = [];
	for (const block of content) {
		if (!block || typeof block !== "object") continue;
		const record = block as ContentBlockLike;
		if (record.type !== "toolCall" || typeof record.name !== "string" || !record.name) continue;
		if (!names.includes(record.name)) {
			names.push(record.name);
			if (names.length >= limit) break;
		}
	}
	return names;
}
