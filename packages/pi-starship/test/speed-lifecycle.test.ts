import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { test, vi } from "vitest";
import { createMockContext, createMockPi } from "../../../test/support.js";

const model = { provider: "openai", id: "test-model" };
const assistant = {
	role: "assistant",
	provider: model.provider,
	model: model.id,
	content: [],
	stopReason: "stop",
	usage: { output: 200 },
};

type FooterFactory = (
	tui: { requestRender(): void },
	theme: { fg(role: string, text: string): string },
	data: {
		getGitBranch(): null;
		getExtensionStatuses(): ReadonlyMap<string, string>;
		onBranchChange(): () => void;
	},
) => { render(width: number): string[]; dispose(): void };

async function setup(
	t: { onTestFinished(callback: () => void | Promise<void>): void },
	mode: "tui" | "rpc" | "print" | "json" = "tui",
	document = "format = '$speed'\n",
) {
	const agentDir = mkdtempSync(join(tmpdir(), "pi-starship-speed-"));
	const previous = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = agentDir;
	writeFileSync(join(agentDir, "pi-starship.toml"), document);
	vi.resetModules();
	const { default: piStarship } = await import("../src/pi-starship.js");
	let now = 0;
	const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
	const mock = createMockPi();
	piStarship(mock.pi);
	const context = createMockContext({ mode, model });
	async function emit(name: string, event = {}, ctx: ExtensionContext = context.ctx) {
		for (const handler of mock.events.get(name) ?? []) await handler(event, ctx);
	}
	await emit("session_start");
	let renders = 0;
	const footers: ReturnType<FooterFactory>[] = [];
	function mount(owner = context) {
		const footer = (owner.footer as FooterFactory)(
			{
				requestRender() {
					renders += 1;
				},
			},
			{ fg: (_role, text) => text },
			{
				getGitBranch: () => null,
				getExtensionStatuses: () => new Map(),
				onBranchChange: () => () => undefined,
			},
		);
		footers.push(footer);
		return footer;
	}
	t.onTestFinished(async () => {
		await emit("session_shutdown");
		for (const footer of footers) footer.dispose();
		clock.mockRestore();
		if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previous;
		rmSync(agentDir, { recursive: true, force: true });
	});
	return {
		context,
		emit,
		mount,
		setTime(value: number) {
			now = value;
		},
		get renders() {
			return renders;
		},
		content: (ctx?: ExtensionContext) =>
			emit(
				"message_update",
				{
					message: assistant,
					assistantMessageEvent: { type: "text_delta", delta: "hello", partial: assistant },
				},
				ctx,
			),
	};
}

function text(footer: ReturnType<FooterFactory>): string {
	return stripVTControlCharacters(footer.render(200).join("\n")).trim();
}

test("speed footer updates on first content and final usage, resetting for each request", async (t) => {
	const runtime = await setup(t);
	const footer = runtime.mount();
	assert.equal(text(footer), "TTFT — · — tok/s");
	await runtime.emit("before_provider_request");
	runtime.setTime(500);
	await runtime.emit("after_provider_response", { status: 200 });
	await runtime.emit("provider_stream_event", { data: { type: "start" } });
	await runtime.emit("message_update", {
		message: assistant,
		assistantMessageEvent: { type: "text_start", contentIndex: 0, partial: assistant },
	});
	for (const identity of [{ model: "other" }, { provider: "other" }]) {
		const message = { ...assistant, ...identity };
		await runtime.emit("message_update", {
			message,
			assistantMessageEvent: { type: "text_delta", delta: "ignored", partial: message },
		});
		await runtime.emit("message_end", { message });
	}
	assert.equal(text(footer), "TTFT — · — tok/s");
	const rendersBefore = runtime.renders;
	runtime.setTime(1250);
	await runtime.content();
	assert.ok(runtime.renders > rendersBefore);
	assert.equal(text(footer), "TTFT 1.25s · — tok/s");
	runtime.setTime(3000);
	await runtime.content();
	runtime.setTime(4000);
	await runtime.emit("message_end", {
		message: { ...assistant, usage: { ...assistant.usage, reasoning: 100 } },
	});
	await runtime.emit("agent_end");
	await runtime.emit("agent_settled");
	runtime.setTime(9000);
	await runtime.content();
	await runtime.emit("message_end", { message: assistant });
	assert.equal(text(footer), "TTFT 1.25s · 50.0 tok/s");
	runtime.setTime(100_000);
	await runtime.emit("before_provider_request");
	assert.equal(text(footer), "TTFT 1.25s · 50.0 tok/s");
	runtime.setTime(100_500);
	await runtime.content();
	assert.equal(text(footer), "TTFT 0.88s · 50.0 tok/s");
	runtime.setTime(102_000);
	await runtime.emit("message_end", { message: { ...assistant, stopReason: "toolUse" } });
	assert.equal(text(footer), "TTFT 0.88s · 66.7 tok/s");
});

test("throughput falls back to Pi's final stream duration without inventing TTFT", async (t) => {
	const runtime = await setup(t);
	const footer = runtime.mount();
	for (const overrides of [
		...[undefined, 0, -1, Number.NaN, Infinity].map((durationMs) => ({ durationMs })),
		{ model: "other" },
		{ provider: "other" },
		{ stopReason: "aborted" },
	]) {
		const message = { ...assistant, durationMs: 2000, ...overrides };
		await runtime.emit("message_start", { message });
		await runtime.emit("message_end", { message });
	}
	const message = { ...assistant, durationMs: 2000 };
	await runtime.emit("message_start", { message: assistant });
	await runtime.emit("model_select");
	await runtime.emit("message_end", { message });
	assert.equal(text(footer), "TTFT — · — tok/s");

	await runtime.emit("message_start", { message: assistant });
	await runtime.content();
	await runtime.emit("message_end", { message });
	assert.equal(text(footer), "TTFT — · 100.0 tok/s");

	await runtime.emit("before_provider_request");
	await runtime.emit("message_start", { message: assistant });
	runtime.setTime(500);
	await runtime.content();
	runtime.setTime(3000);
	await runtime.emit("message_end", { message });
	assert.equal(text(footer), "TTFT 0.50s · 80.0 tok/s");
});

test("TTFT accepts nonempty content across every normalized content event", async (t) => {
	const runtime = await setup(t);
	const footer = runtime.mount();
	let measured = false;
	for (const [type, content, delta, expected] of [
		["text_start", [{ type: "text", text: "hello" }], "", true],
		["text_delta", [], " ", true],
		["text_end", [{ type: "text", text: "hello" }], "", true],
		["thinking_start", [{ type: "thinking", thinking: "reason" }], "", true],
		["thinking_delta", [], "reason", true],
		["thinking_end", [{ type: "thinking", thinking: "reason" }], "", true],
		[
			"thinking_start",
			[{ type: "thinking", thinking: "", redacted: true, thinkingSignature: "opaque" }],
			"",
			true,
		],
		["toolcall_start", [{ type: "toolCall", id: "call", name: "read", arguments: {} }], "", true],
		["toolcall_delta", [], "{", true],
		["toolcall_end", [{ type: "toolCall", id: "call", name: "read", arguments: {} }], "", true],
		["text_start", [{ type: "text", text: "" }], "", false],
		...[
			"text_start",
			"thinking_start",
			"toolcall_start",
			"text_delta",
			"thinking_delta",
			"toolcall_delta",
			"text_end",
			"thinking_end",
		].map((type) => [type, [], "", false] as const),
	] as const) {
		runtime.setTime(0);
		await runtime.emit("before_provider_request");
		runtime.setTime(500);
		const partial = { ...assistant, content };
		await runtime.emit("message_update", {
			message: partial,
			assistantMessageEvent: { type, contentIndex: 0, partial, delta },
		});
		measured ||= expected;
		// Each counted request adds 0.5s, so the session mean stays 0.50s once any request measured.
		assert.equal(text(footer), measured ? "TTFT 0.50s · — tok/s" : "TTFT — · — tok/s", type);
	}
});

test("completion status and usage determine whether throughput is available", async (t) => {
	const runtime = await setup(t);
	const footer = runtime.mount();
	for (const [stopReason, output, duration, expected] of [
		// Measured TTFT stays in the session mean even when the request later fails.
		...["error", "aborted", "pending", "deferred"].map(
			(reason) => [reason, 200, 1000, "TTFT 0.00s · — tok/s"] as const,
		),
		...[undefined, -1, Number.NaN, Number.POSITIVE_INFINITY].map(
			(output) => ["stop", output, 1000, "TTFT 0.00s · — tok/s"] as const,
		),
		["stop", 200, 0, "TTFT 0.00s · — tok/s"],
		["stop", 0, 1000, "TTFT 0.00s · 0.0 tok/s"],
		["length", 200, 1000, "TTFT 0.00s · 100.0 tok/s"],
	] as const) {
		runtime.setTime(0);
		await runtime.emit("before_provider_request");
		await runtime.content();
		runtime.setTime(duration);
		await runtime.emit("message_end", { message: { ...assistant, stopReason, usage: { output } } });
		await runtime.emit("agent_settled");
		assert.equal(text(footer), expected);
	}
	runtime.setTime(0);
	await runtime.emit("before_provider_request");
	runtime.setTime(1000);
	await runtime.emit("message_end", { message: assistant });
	assert.equal(text(footer), "TTFT 0.00s · 133.3 tok/s");
});

test("model changes, cancellation, tree navigation and footer disposal clear speed", async (t) => {
	const runtime = await setup(t);
	let footer = runtime.mount();
	await runtime.emit("before_provider_request");
	runtime.setTime(500);
	await runtime.content();
	await runtime.emit("model_select", { model: { ...model, id: "other" } });
	await runtime.emit("message_end", { message: assistant });
	assert.equal(text(footer), "TTFT — · — tok/s");
	await runtime.emit("before_provider_request");
	runtime.setTime(1000);
	await runtime.content();
	// An unfinished request keeps its measured TTFT in the session mean; only the pending tracker clears.
	await runtime.emit("agent_settled");
	assert.equal(text(footer), "TTFT 0.50s · — tok/s");
	await runtime.emit("before_provider_request");
	runtime.setTime(1500);
	await runtime.content();
	await runtime.emit("session_tree");
	footer.dispose();
	footer = runtime.mount();
	assert.equal(text(footer), "TTFT — · — tok/s");
	await runtime.emit("before_provider_request");
	runtime.setTime(2000);
	await runtime.content();
	footer.dispose();
	await runtime.emit("message_end", { message: assistant });
	assert.equal(text(footer), "TTFT — · — tok/s");
});

test("session replacement rejects all late speed events from the previous session", async (t) => {
	const runtime = await setup(t);
	const oldFooter = runtime.mount();
	await runtime.emit("before_provider_request");
	runtime.setTime(500);
	await runtime.content();
	const next = createMockContext({ mode: "tui", model });
	await runtime.emit("session_start", {}, next.ctx);
	const nextFooter = runtime.mount(next);
	oldFooter.dispose();
	await runtime.emit("before_provider_request", {}, next.ctx);
	await runtime.emit("before_provider_request");
	await runtime.content();
	await runtime.emit("message_end", { message: assistant });
	await runtime.emit("model_select");
	await runtime.emit("agent_settled");
	await runtime.emit("session_shutdown");
	assert.equal(text(nextFooter), "TTFT — · — tok/s");
	runtime.setTime(1000);
	await runtime.content(next.ctx);
	runtime.setTime(2500);
	await runtime.emit("message_end", { message: assistant }, next.ctx);
	assert.equal(text(nextFooter), "TTFT 0.50s · 100.0 tok/s");
	await runtime.emit("session_shutdown", {}, next.ctx);
	assert.equal(next.footer, undefined);
});

test("compaction activity ticks independently of response time and clears on every outcome", async (t) => {
	vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
	t.onTestFinished(() => {
		vi.useRealTimers();
	});
	const runtime = await setup(
		t,
		"tui",
		"format = '$activity|$speed'\n[activity]\nformat = '$live'\n[speed]\nformat = 'Time $duration'\n",
	);
	const timersBeforeMount = vi.getTimerCount();
	const footer = runtime.mount();
	await runtime.emit("input", { source: "interactive" });
	await runtime.emit("message_start", { message: userMessage });
	runtime.setTime(1000);
	await runtime.emit("agent_settled");
	assert.equal(text(footer), "|Time 00:01");
	let start = 10_000;
	for (const reason of ["manual", "threshold", "overflow"]) {
		for (const [event, outcome] of [
			["session_compact", {}],
			["session_compact_failed", { aborted: false, errorMessage: "Summary failed" }],
			["session_compact_failed", { aborted: true }],
		] as const) {
			runtime.setTime(start);
			await runtime.emit("session_before_compact", {
				reason,
				willRetry: reason === "overflow",
				signal: new AbortController().signal,
			});
			assert.equal(text(footer), "compacting 00:00|Time 00:01");
			const renders = runtime.renders;
			runtime.setTime(start + 84_999);
			vi.advanceTimersByTime(1000);
			assert.equal(runtime.renders, renders + 1);
			assert.equal(text(footer), "compacting 01:24|Time 00:01");
			await runtime.emit(event, { reason, ...outcome });
			assert.equal(text(footer), "|Time 00:01");
			const finishedRenders = runtime.renders;
			vi.advanceTimersByTime(1000);
			assert.equal(runtime.renders, finishedRenders);
			start += 100_000;
		}
	}
	footer.dispose();
	assert.equal(vi.getTimerCount(), timersBeforeMount);
});

test("compaction cancellation restores thinking without replacing UI waits or Pi cancellation", async (t) => {
	const runtime = await setup(t, "tui", "format = '$activity'\n[activity]\nformat = '$live'\n");
	const footer = runtime.mount();
	await runtime.emit("agent_start");
	const operation = new AbortController();
	const removeListener = vi.spyOn(operation.signal, "removeEventListener");
	await runtime.emit("session_before_compact", { signal: operation.signal });
	runtime.setTime(1000);
	assert.equal(text(footer), "compacting 00:01");
	await runtime.emit("model_select");
	assert.equal(text(footer), "compacting 00:01");
	await runtime.emit("ui_prompt_start", { kind: "confirm", title: "Continue?" });
	assert.equal(text(footer), "waiting for confirm · Continue?");
	await runtime.emit("ui_prompt_end");
	assert.equal(text(footer), "compacting 00:01");
	operation.abort();
	assert.equal(text(footer), "thinking");
	assert.equal(removeListener.mock.calls.length, 1);
	await runtime.emit("session_compact_failed", { aborted: true });
	assert.equal(text(footer), "thinking");

	await runtime.emit("session_before_compact", { signal: operation.signal });
	assert.equal(text(footer), "thinking");
	const completed = new AbortController();
	await runtime.emit("session_before_compact", { signal: completed.signal });
	await runtime.emit("agent_end");
	assert.equal(text(footer), "compacting 00:00");
	await runtime.emit("session_compact");
	assert.equal(text(footer), "");
	const renders = runtime.renders;
	completed.abort();
	assert.equal(runtime.renders, renders);
});

test("compaction releases abort listeners on navigation, reload, replacement, disposal and shutdown", async (t) => {
	const runtime = await setup(t, "tui", "format = '$activity'\n[activity]\nformat = '$live'\n");
	let footer = runtime.mount();
	for (const event of ["session_tree", "session_start"]) {
		const operation = new AbortController();
		const removeListener = vi.spyOn(operation.signal, "removeEventListener");
		await runtime.emit("session_before_compact", { signal: operation.signal });
		assert.equal(text(footer), "compacting 00:00");
		await runtime.emit(event);
		footer.dispose();
		footer = runtime.mount();
		assert.equal(text(footer), "");
		assert.equal(removeListener.mock.calls.length, 1);
		const renders = runtime.renders;
		operation.abort();
		assert.equal(runtime.renders, renders);
	}

	const previousOperation = new AbortController();
	const removePreviousListener = vi.spyOn(previousOperation.signal, "removeEventListener");
	await runtime.emit("session_before_compact", { signal: previousOperation.signal });
	const next = createMockContext({ mode: "tui", model });
	await runtime.emit("session_start", {}, next.ctx);
	const nextFooter = runtime.mount(next);
	assert.equal(removePreviousListener.mock.calls.length, 1);
	const currentOperation = new AbortController();
	await runtime.emit("session_before_compact", { signal: currentOperation.signal }, next.ctx);
	footer.dispose();
	previousOperation.abort();
	await runtime.emit("session_before_compact", { signal: new AbortController().signal });
	await runtime.emit("session_compact");
	await runtime.emit("session_compact_failed", { aborted: true });
	await runtime.emit("session_shutdown");
	assert.equal(text(nextFooter), "compacting 00:00");

	const removeCurrentListener = vi.spyOn(currentOperation.signal, "removeEventListener");
	nextFooter.dispose();
	nextFooter.dispose();
	assert.equal(removeCurrentListener.mock.calls.length, 1);
	await runtime.emit("session_before_compact", { signal: new AbortController().signal }, next.ctx);
	assert.equal(text(nextFooter), "");
	const renders = runtime.renders;
	currentOperation.abort();
	assert.equal(runtime.renders, renders);
	await runtime.emit("session_tree", {}, next.ctx);
	const finalFooter = runtime.mount(next);
	const finalOperation = new AbortController();
	const removeFinalListener = vi.spyOn(finalOperation.signal, "removeEventListener");
	await runtime.emit("session_before_compact", { signal: finalOperation.signal }, next.ctx);
	await runtime.emit("session_shutdown", {}, next.ctx);
	assert.equal(removeFinalListener.mock.calls.length, 1);
	assert.equal(next.footer, undefined);
	assert.equal(text(finalFooter), "");
});

const durationDocument = "format = '$speed'\n[speed]\nformat = 'Time $duration'\n";
const userMessage = { role: "user", content: "hello", timestamp: 0 };

test("duration spans input preparation, tool loops, retries and continuations until settled", async (t) => {
	const runtime = await setup(t, "tui", durationDocument);
	const footer = runtime.mount();
	assert.equal(text(footer), "Time —");
	await runtime.emit("input", { source: "interactive" });
	runtime.setTime(2000);
	await runtime.emit("before_agent_start", { messageType: "user" });
	await runtime.emit("agent_start");
	await runtime.emit("message_start", { message: userMessage });
	assert.equal(text(footer), "Time 00:02");
	for (let turn = 0; turn < 20; turn += 1) {
		runtime.setTime(3000 + turn * 1000);
		await runtime.emit("turn_start");
		await runtime.emit("before_provider_request");
		await runtime.emit("message_end", { message: { ...assistant, stopReason: "toolUse" } });
		await runtime.emit("tool_execution_start", { toolName: "read" });
		await runtime.emit("tool_execution_end", { toolName: "read" });
		await runtime.emit("turn_end");
	}
	await runtime.emit("agent_end");
	runtime.setTime(25_000);
	await runtime.emit("session_before_compact", {
		reason: "overflow",
		willRetry: true,
		signal: new AbortController().signal,
	});
	await runtime.emit("session_compact", { reason: "overflow", willRetry: true });
	await runtime.emit("agent_start");
	await runtime.emit("before_provider_request");
	runtime.setTime(30_000);
	await runtime.emit("message_end", { message: assistant });
	await runtime.emit("agent_end");
	assert.equal(text(footer), "Time 00:30");
	const rendersBefore = runtime.renders;
	runtime.setTime(31_250);
	await runtime.emit("agent_settled", { aborted: false });
	assert.ok(runtime.renders > rendersBefore);
	assert.equal(text(footer), "Time 00:31");
	runtime.setTime(90_000);
	assert.equal(text(footer), "Time 00:31");

	await runtime.emit("input", { source: "interactive" });
	await runtime.emit("agent_start");
	await runtime.emit("message_start", { message: userMessage });
	runtime.setTime(91_000);
	for (const streamingBehavior of ["steer", "followUp"]) {
		await runtime.emit("input", { source: "interactive", streamingBehavior });
		await runtime.emit("message_start", { message: userMessage });
	}
	await runtime.emit("model_select");
	assert.equal(text(footer), "Time 00:01");
	runtime.setTime(94_500);
	await runtime.emit("agent_settled", { aborted: false });
	assert.equal(text(footer), "Time 00:04");
});

test("duration ticks before provider content, freezes when settled, and releases its footer timer", async (t) => {
	vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
	t.onTestFinished(() => {
		vi.useRealTimers();
	});
	const runtime = await setup(t, "tui", durationDocument);
	const timersBeforeMount = vi.getTimerCount();
	const footer = runtime.mount();
	const rendersBefore = runtime.renders;
	await runtime.emit("input", { source: "interactive" });
	await runtime.emit("message_start", { message: userMessage });
	assert.ok(runtime.renders > rendersBefore);
	assert.equal(text(footer), "Time 00:00");
	const rendersAtStart = runtime.renders;
	runtime.setTime(1000);
	vi.advanceTimersByTime(1000);
	assert.ok(runtime.renders > rendersAtStart);
	assert.equal(text(footer), "Time 00:01");
	runtime.setTime(2000);
	vi.advanceTimersByTime(1000);
	assert.equal(text(footer), "Time 00:02");
	await runtime.emit("agent_end");
	runtime.setTime(3000);
	vi.advanceTimersByTime(1000);
	assert.equal(text(footer), "Time 00:03");
	await runtime.emit("agent_settled");
	const settledRenders = runtime.renders;
	runtime.setTime(4000);
	vi.advanceTimersByTime(1000);
	assert.equal(runtime.renders, settledRenders);
	assert.equal(text(footer), "Time 00:03");
	await runtime.emit("input", { source: "interactive" });
	await runtime.emit("message_start", { message: userMessage });
	assert.equal(text(footer), "Time 00:00");
	const next = createMockContext({ mode: "tui", model });
	await runtime.emit("session_start", {}, next.ctx);
	const nextFooter = runtime.mount(next);
	await runtime.emit("input", { source: "interactive" }, next.ctx);
	await runtime.emit("message_start", { message: userMessage }, next.ctx);
	const replacementRenders = runtime.renders;
	runtime.setTime(5000);
	vi.advanceTimersByTime(1000);
	assert.equal(runtime.renders, replacementRenders + 1);
	assert.equal(text(nextFooter), "Time 00:01");
	footer.dispose();
	nextFooter.dispose();
	assert.equal(vi.getTimerCount(), timersBeforeMount);
	const disposedRenders = runtime.renders;
	vi.advanceTimersByTime(1000);
	assert.equal(runtime.renders, disposedRenders);
	await runtime.emit("session_shutdown", {}, next.ctx);
});

test("handled inputs do not replace duration; accepted user messages are timed regardless of source", async (t) => {
	const runtime = await setup(t, "tui", durationDocument);
	const footer = runtime.mount();
	await runtime.emit("input", { source: "interactive" });
	await runtime.emit("message_start", { message: userMessage });
	runtime.setTime(1000);
	await runtime.emit("agent_settled");
	assert.equal(text(footer), "Time 00:01");
	runtime.setTime(2000);
	await runtime.emit("input", { source: "interactive" });
	await runtime.emit("before_agent_start", { messageType: "custom" });
	await runtime.emit("agent_start");
	await runtime.emit("message_start", { message: assistant });
	runtime.setTime(4000);
	await runtime.emit("agent_settled");
	assert.equal(text(footer), "Time 00:01");
	await runtime.emit("input", { source: "extension" });
	await runtime.emit("message_start", { message: userMessage });
	runtime.setTime(6500);
	await runtime.emit("agent_settled");
	assert.equal(text(footer), "Time 00:02");
});

test("duration retains the first submission during startup and counts cancellation", async (t) => {
	const runtime = await setup(t, "tui", durationDocument);
	const footer = runtime.mount();
	await runtime.emit("input", { source: "interactive" });
	runtime.setTime(2000);
	await runtime.emit("input", { source: "interactive", streamingBehavior: "followUp" });
	await runtime.emit("agent_start");
	await runtime.emit("message_start", { message: userMessage });
	runtime.setTime(3000);
	await runtime.emit("agent_end");
	await runtime.emit("agent_settled", { aborted: true });
	assert.equal(text(footer), "Time 00:03");
	runtime.setTime(4000);
	await runtime.emit("agent_settled");
	assert.equal(text(footer), "Time 00:03");
});

test("duration resets on navigation, reload, replacement, disposal and shutdown", async (t) => {
	const runtime = await setup(t, "tui", durationDocument);
	let footer = runtime.mount();
	for (const event of ["session_tree", "session_start"]) {
		await runtime.emit("input", { source: "interactive" });
		await runtime.emit("message_start", { message: userMessage });
		runtime.setTime(1000);
		await runtime.emit("agent_settled");
		assert.notEqual(text(footer), "Time —");
		await runtime.emit(event);
		footer.dispose();
		footer = runtime.mount();
		assert.equal(text(footer), "Time —");
		runtime.setTime(0);
	}
	await runtime.emit("input", { source: "interactive" });
	await runtime.emit("message_start", { message: userMessage });
	const next = createMockContext({ mode: "tui", model });
	await runtime.emit("session_start", {}, next.ctx);
	const nextFooter = runtime.mount(next);
	footer.dispose();
	await runtime.emit("input", { source: "interactive" });
	await runtime.emit("message_start", { message: userMessage });
	await runtime.emit("agent_settled");
	assert.equal(text(nextFooter), "Time —");
	await runtime.emit("input", { source: "interactive" }, next.ctx);
	await runtime.emit("message_start", { message: userMessage }, next.ctx);
	nextFooter.dispose();
	runtime.setTime(1000);
	await runtime.emit("agent_settled", {}, next.ctx);
	assert.equal(text(nextFooter), "Time —");
	await runtime.emit("session_shutdown", {}, next.ctx);
	await runtime.emit("input", { source: "interactive" }, next.ctx);
	await runtime.emit("message_start", { message: userMessage }, next.ctx);
	await runtime.emit("agent_settled", {}, next.ctx);
	assert.equal(text(nextFooter), "Time —");
});

for (const mode of ["print", "json", "rpc"] as const) {
	test(`speed events install no footer or notifications in ${mode} mode`, async (t) => {
		const runtime = await setup(t, mode);
		await runtime.emit("input", { source: mode === "rpc" ? "rpc" : "interactive" });
		await runtime.emit("message_start", { message: userMessage });
		await runtime.emit("session_before_compact", { signal: new AbortController().signal });
		await runtime.emit("session_compact_failed", { aborted: true });
		await runtime.emit("before_provider_request");
		runtime.setTime(1000);
		await runtime.content();
		runtime.setTime(4000);
		await runtime.emit("message_end", { message: assistant });
		await runtime.emit("agent_settled");
		assert.equal(runtime.context.footer, undefined);
		assert.deepEqual(runtime.context.notifications, []);
		await runtime.emit("session_shutdown");
	});
}
