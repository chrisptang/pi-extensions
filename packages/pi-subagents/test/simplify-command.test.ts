import assert from "node:assert/strict";
import { test } from "vitest";
import { createMockContext, createMockPi } from "../../../test/support.js";
import { registerSimplifyCommand } from "../src/simplify-command.js";

for (const mode of ["tui", "rpc"] as const) {
	test(`simplify sends the diff cleanup workflow as one user message in ${mode}`, async () => {
		const mock = createMockPi();
		const { ctx } = createMockContext({ mode });
		registerSimplifyCommand(mock.pi);
		const command = mock.commands.get("simplify");
		assert.ok(command);
		await command.handler("", ctx);
		const prompt = mock.sentUserMessages[0]?.text ?? "";
		for (const rule of [
			"git diff @{upstream}...HEAD",
			"git diff main...HEAD",
			"git diff HEAD~1",
			"git diff HEAD",
			"Reuse:",
			"Simplification:",
			"Efficiency:",
			"Altitude:",
			"subagent_spawn",
			'agent: "explorer"',
			"subagent_wait",
			"single-pass",
			"Deduplicate",
			"intended behavior",
		])
			assert.ok(prompt.includes(rule), `missing ${rule}`);
		await command.handler(" \t ", ctx);
		assert.deepEqual(
			mock.sentUserMessages.map(({ text }) => text),
			[prompt, prompt],
		);
		for (const target of ["#123", "feature/cleanup", "src/path with spaces.ts"]) {
			await command.handler(target, ctx);
			assert.equal(
				mock.sentUserMessages.at(-1)?.text,
				`Review target: ${JSON.stringify(target)}\n\n${prompt}`,
			);
		}
		assert.equal(mock.events.size, 0);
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
