import assert from "node:assert/strict";
import {
	type Api,
	type AssistantMessage,
	createAssistantMessageEventStream,
	type Model,
	type SimpleStreamOptions,
} from "@earendil-works/pi-ai";
import { test } from "vitest";
import { buildUserPrompt, extractAssistantText, streamSideQuestion } from "../src/side-question.js";

function createModel(overrides: Partial<Model<Api>> = {}): Model<Api> {
	return {
		id: "test-model",
		name: "Test Model",
		api: "anthropic-messages",
		provider: "anthropic",
		baseUrl: "https://api.example.com",
		reasoning: true,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 100_000,
		maxTokens: 4096,
		...overrides,
	};
}

function createAssistantMessage(
	text: string,
	overrides: Partial<AssistantMessage> = {},
): AssistantMessage {
	return {
		role: "assistant",
		content: text ? [{ type: "text", text }] : [],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "test-model",
		usage: {
			input: 10,
			output: 5,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 15,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: Date.now(),
		...overrides,
	};
}

test("streamSideQuestion emits thinking and incremental text updates and returns final answer", async () => {
	const textUpdates: string[] = [];
	let thinkingEvents = 0;
	let capturedOptions: SimpleStreamOptions | undefined;

	const result = await streamSideQuestion({
		model: createModel(),
		question: "What changed?",
		conversationContext: "User: hello",
		thinkingLevel: "medium",
		auth: { apiKey: "key-1" },
		streamSimple: (_model, _context, options) => {
			capturedOptions = options;
			const stream = createAssistantMessageEventStream();
			const partial = createAssistantMessage("");
			queueMicrotask(() => {
				stream.push({ type: "start", partial });
				stream.push({ type: "thinking_start", contentIndex: 0, partial });
				partial.content.push({ type: "text", text: "Hello" });
				stream.push({ type: "text_delta", contentIndex: 0, delta: "Hello", partial });
				partial.content[0] = { type: "text", text: "Hello world" };
				stream.push({ type: "text_delta", contentIndex: 0, delta: " world", partial });
				const finalMessage = createAssistantMessage("Hello world");
				stream.push({ type: "done", reason: "stop", message: finalMessage });
			});
			return stream;
		},
		onThinking: () => {
			thinkingEvents += 1;
		},
		onText: (text) => {
			textUpdates.push(text);
		},
	});

	assert.equal(thinkingEvents, 1);
	assert.deepEqual(textUpdates, ["Hello", "Hello world"]);
	assert.equal(capturedOptions?.reasoning, "medium");
	assert.equal(result.kind, "answered");
	if (result.kind === "answered") {
		assert.equal(result.answer, "Hello world");
	}
});

test("streamSideQuestion omits reasoning when thinkingLevel is off and attaches OpenCode session headers", async () => {
	let capturedOptions: SimpleStreamOptions | undefined;

	const result = await streamSideQuestion({
		model: createModel({ provider: "opencode", baseUrl: "https://opencode.ai/v1" }),
		question: "Quick check",
		conversationContext: "",
		thinkingLevel: "off",
		auth: { apiKey: "k", headers: { "x-custom": "1", "x-opencode-client": "override" } },
		sessionId: "sess-123",
		streamSimple: (_model, _context, options) => {
			capturedOptions = options;
			const stream = createAssistantMessageEventStream();
			const finalMessage = createAssistantMessage("Done");
			queueMicrotask(() => {
				stream.push({ type: "done", reason: "stop", message: finalMessage });
			});
			return stream;
		},
	});

	assert.equal(result.kind, "answered");
	assert.equal(capturedOptions?.reasoning, undefined);
	assert.deepEqual(capturedOptions?.headers, {
		"x-opencode-session": "sess-123",
		"x-opencode-client": "override",
		"x-custom": "1",
	});
});

test("streamSideQuestion handles abort, provider error, and synchronous throw cleanly", async () => {
	const controller = new AbortController();
	controller.abort();
	const aborted = await streamSideQuestion({
		model: createModel(),
		question: "Aborted",
		conversationContext: "",
		thinkingLevel: "off",
		auth: { apiKey: "k" },
		signal: controller.signal,
		streamSimple: () => {
			throw new Error("should not be called");
		},
	});
	assert.deepEqual(aborted, { kind: "aborted" });

	const providerError = await streamSideQuestion({
		model: createModel(),
		question: "Fail",
		conversationContext: "",
		thinkingLevel: "off",
		auth: { apiKey: "k" },
		streamSimple: () => {
			const stream = createAssistantMessageEventStream();
			const errorMessage = createAssistantMessage("", {
				stopReason: "error",
				errorMessage: "Rate limited",
			});
			queueMicrotask(() => {
				stream.push({ type: "error", reason: "error", error: errorMessage });
			});
			return stream;
		},
	});
	assert.deepEqual(providerError, { kind: "error", message: "Rate limited" });

	const thrown = await streamSideQuestion({
		model: createModel(),
		question: "Throw",
		conversationContext: "",
		thinkingLevel: "off",
		auth: { apiKey: "k" },
		streamSimple: () => {
			throw new Error("No provider");
		},
	});
	assert.deepEqual(thrown, { kind: "error", message: "No provider" });
});

test("buildUserPrompt and extractAssistantText format side prompts and text blocks", () => {
	const prompt = buildUserPrompt("Why?", "User: hi");
	assert.match(prompt, /<side_question>\nWhy\?\n<\/side_question>/u);
	assert.match(prompt, /<conversation_context>\nUser: hi\n<\/conversation_context>/u);

	const emptyPrompt = buildUserPrompt("Why?", "");
	assert.match(emptyPrompt, /No prior conversation context was available\./u);

	const text = extractAssistantText(
		createAssistantMessage("", {
			content: [
				{ type: "thinking", thinking: "internal" },
				{ type: "text", text: "First" },
				{ type: "text", text: "Second" },
			],
		}),
	);
	assert.equal(text, "First\nSecond");
});
