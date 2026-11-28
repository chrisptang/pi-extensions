import assert from "node:assert/strict";
import { afterEach, test, vi } from "vitest";
import { createMockPi } from "../../../test/support.js";
import childSpeed, { RATE_STATUS, TTFT_STATUS } from "../src/child-speed.js";

afterEach(() => vi.restoreAllMocks());

function child() {
	const mock = createMockPi();
	childSpeed(mock.pi);
	const setStatus = vi.fn();
	const emit = (name: string, event: unknown) => {
		for (const handler of mock.events.get(name) ?? []) handler(event, { ui: { setStatus } });
	};
	return {
		setStatus,
		start: () => emit("before_provider_request", {}),
		update: (assistantMessageEvent: unknown) => emit("message_update", { assistantMessageEvent }),
		end: (stopReason: string, output: number, durationMs?: number) =>
			emit("message_end", {
				message: { role: "assistant", stopReason, usage: { output }, durationMs },
			}),
	};
}

test("job speed averages first content once per request and weights throughput by request time", () => {
	const clock = vi.spyOn(performance, "now").mockReturnValue(100);
	const job = child();
	job.start();
	job.update({ type: "start" });
	job.update({ type: "text_delta", delta: "" });
	assert.equal(job.setStatus.mock.calls.length, 0);
	clock.mockReturnValue(300);
	job.update({ type: "thinking_delta", delta: "private" });
	job.update({ type: "text_delta", delta: "answer" });
	clock.mockReturnValue(1100);
	job.end("toolUse", 20);
	clock.mockReturnValue(9000); // Tool execution between the requests is not model time.
	job.start();
	clock.mockReturnValue(9400);
	job.update({
		type: "toolcall_start",
		contentIndex: 0,
		partial: { content: [{ type: "toolCall", name: "read" }] },
	});
	clock.mockReturnValue(12000);
	job.end("stop", 100);
	assert.deepEqual(job.setStatus.mock.calls, [
		[TTFT_STATUS, "0.2"],
		[RATE_STATUS, "20"],
		[TTFT_STATUS, "0.3"],
		[RATE_STATUS, "30"],
	]);
});

test("missing hooks and failed retries do not invent measurements", () => {
	const clock = vi.spyOn(performance, "now").mockReturnValue(0);
	const job = child();
	job.update({ type: "text_delta", delta: "no request timestamp" });
	job.end("length", 12, 500);
	job.end("stop", 12);
	job.end("stop", 12, 0);
	job.start();
	clock.mockReturnValue(500);
	job.end("error", 500);
	job.start();
	clock.mockReturnValue(600);
	job.update({
		type: "thinking_end",
		contentIndex: 0,
		partial: { content: [{ type: "thinking", redacted: true, thinkingSignature: "signature" }] },
	});
	job.end("aborted", 500);
	assert.deepEqual(job.setStatus.mock.calls, [
		[RATE_STATUS, "24"],
		[TTFT_STATUS, "0.1"],
	]);
});
