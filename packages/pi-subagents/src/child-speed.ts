import type { ExtensionAPI, MessageUpdateEvent } from "@earendil-works/pi-coding-agent";
import type { ChildActivity } from "./types.js";

export const TTFT_STATUS = "pi-subagents:ttft-seconds";
export const RATE_STATUS = "pi-subagents:tokens-per-second";

export function readSpeedStatus(key: unknown, text: unknown): ChildActivity | undefined {
	if (key !== TTFT_STATUS && key !== RATE_STATUS) return undefined;
	if (typeof text !== "string" || !text.trim()) return undefined;
	const value = Number(text);
	if (!Number.isFinite(value) || value < 0) return undefined;
	return { type: "speed", metric: key === TTFT_STATUS ? "ttftSeconds" : "tokensPerSecond", value };
}

// Each RPC child runs one job. Publish only numeric readings, never stream content.
export default function childSpeed(pi: ExtensionAPI): void {
	let startedAt: number | undefined;
	let seenContent = false;
	let ttftMs = 0;
	let samples = 0;
	let outputTokens = 0;
	let elapsedMs = 0;

	pi.on("before_provider_request", () => {
		startedAt = performance.now();
		seenContent = false;
	});
	pi.on("message_update", ({ assistantMessageEvent }, ctx) => {
		if (startedAt === undefined || seenContent || !hasContent(assistantMessageEvent)) return;
		seenContent = true;
		ttftMs += performance.now() - startedAt;
		samples++;
		ctx.ui.setStatus(TTFT_STATUS, String(ttftMs / samples / 1000));
	});
	pi.on("message_end", ({ message }, ctx) => {
		if (message.role !== "assistant") return;
		const ms = startedAt === undefined ? message.durationMs : performance.now() - startedAt;
		startedAt = undefined;
		if (!["stop", "length", "toolUse"].includes(message.stopReason)) return;
		const output = message.usage.output;
		if (
			ms === undefined ||
			!Number.isFinite(ms) ||
			ms <= 0 ||
			!Number.isFinite(output) ||
			output < 0
		)
			return;
		outputTokens += output;
		elapsedMs += ms;
		ctx.ui.setStatus(RATE_STATUS, String((outputTokens * 1000) / elapsedMs));
	});
}

function hasContent(event: MessageUpdateEvent["assistantMessageEvent"]): boolean {
	switch (event.type) {
		case "text_delta":
		case "thinking_delta":
		case "toolcall_delta":
			return event.delta.length > 0;
		case "text_start":
		case "text_end":
		case "thinking_start":
		case "thinking_end":
		case "toolcall_start":
		case "toolcall_end": {
			const block = event.partial.content[event.contentIndex];
			if (block?.type === "text") return block.text.length > 0;
			if (block?.type === "thinking")
				return !!(block.thinking || (block.redacted && block.thinkingSignature));
			return block?.type === "toolCall" && block.name.length > 0;
		}
		default:
			return false;
	}
}
