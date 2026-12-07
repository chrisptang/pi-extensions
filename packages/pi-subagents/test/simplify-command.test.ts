import assert from "node:assert/strict";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { test } from "vitest";
import { createMockContext, createMockPi } from "../../../test/support.js";
import { registerSimplifyCommand } from "../src/simplify-command.js";

for (const mode of ["tui", "rpc"] as const) {
	test(`simplify delivers the complete free-text request without inspecting the repository in ${mode}`, async () => {
		const mock = createMockPi({ activeTools: ["read"] });
		const { ctx } = createMockContext({ mode, cwd: "/not-a-repository" });
		registerSimplifyCommand(mock.pi);
		const request = "只简化下面的表达式，不改文件：\n" + "a && ".repeat(1000) + "b";
		await mock.commands.get("simplify")?.handler(request, ctx);
		assert.deepEqual(mock.sentUserMessages, [
			{ text: `Simplify according to this request:\n\n${request}`, options: undefined },
		]);
		assert.deepEqual((mock.pi as ExtensionAPI).getActiveTools(), ["read"]);
		assert.equal(mock.events.size, 0);
	});

	test(`bare simplify uses the current conversation in ${mode}`, async () => {
		const mock = createMockPi();
		const { ctx } = createMockContext({ mode });
		registerSimplifyCommand(mock.pi);
		for (const args of ["", " \t "]) await mock.commands.get("simplify")?.handler(args, ctx);
		assert.equal(mock.sentUserMessages.length, 2);
		for (const { text } of mock.sentUserMessages)
			assert.match(text, /what we have been discussing/);
	});

	test(`simplify rejects busy sessions observably in ${mode}`, async () => {
		const mock = createMockPi();
		const context = createMockContext({ mode, isIdle: () => false });
		registerSimplifyCommand(mock.pi);
		await mock.commands.get("simplify")?.handler("", context.ctx);
		assert.match(context.notifications[0]?.message ?? "", /Wait for the current agent turn/);
		assert.equal(mock.sentUserMessages.length, 0);
	});
}

for (const mode of ["print", "json"] as const) {
	test(`simplify rejects ${mode} before starting a model turn`, async () => {
		const mock = createMockPi();
		const { ctx } = createMockContext({ mode });
		registerSimplifyCommand(mock.pi);
		await assert.rejects(
			async () => mock.commands.get("simplify")?.handler("", ctx),
			/requires a TUI or RPC session/,
		);
		assert.equal(mock.sentUserMessages.length, 0);
	});
}
