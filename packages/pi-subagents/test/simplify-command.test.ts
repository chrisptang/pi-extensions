import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, test } from "vitest";
import { createMockContext, createMockPi } from "../../../test/support.js";
import {
	defaultCleanupWorkflow,
	MAX_SIMPLIFY_PROMPT_BYTES,
	projectSimplifyPromptPath,
	registerSimplifyCommand,
	resolveSimplifyPrompt,
	userSimplifyPromptPath,
} from "../src/simplify-command.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
	const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

function writePrompt(filePath: string, content: string): void {
	mkdirSync(path.dirname(filePath), { recursive: true });
	writeFileSync(filePath, content, "utf8");
}

afterEach(() => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) rmSync(dir, { recursive: true, force: true });
	}
});

for (const mode of ["tui", "rpc"] as const) {
	test(`simplify sends the diff cleanup workflow as one user message in ${mode}`, async () => {
		const mock = createMockPi();
		const agentDir = makeTempDir("pi-simplify-agent-");
		const { ctx } = createMockContext({ mode });
		registerSimplifyCommand(mock.pi, { agentDir });
		const command = mock.commands.get("simplify");
		assert.ok(command);
		await command.handler("", ctx);
		const prompt = mock.sentUserMessages[0]?.text ?? "";
		assert.equal(prompt, defaultCleanupWorkflow);
		for (const rule of [
			"git diff @{upstream}...HEAD",
			"git diff main...HEAD",
			"git diff HEAD~1",
			"git diff HEAD",
			"复用性：",
			"简化：",
			"效率：",
			"抽象层级：",
			"subagent_spawn",
			'agent: "explorer"',
			"subagent_wait",
			"本地单次审查",
			"去重",
			"预期行为",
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
				`审查目标：${JSON.stringify(target)}\n\n${prompt}`,
			);
		}
		assert.equal(mock.events.size, 0);
	});

	test(`simplify rejects busy sessions observably in ${mode}`, async () => {
		const mock = createMockPi();
		const context = createMockContext({ mode, isIdle: () => false });
		registerSimplifyCommand(mock.pi, { agentDir: makeTempDir("pi-simplify-agent-") });
		await mock.commands.get("simplify")?.handler("", context.ctx);
		assert.match(context.notifications[0]?.message ?? "", /请等待当前代理回合结束/);
		assert.equal(mock.sentUserMessages.length, 0);
	});
}

for (const mode of ["print", "json"] as const) {
	test(`simplify rejects ${mode} before starting a model turn`, async () => {
		const mock = createMockPi();
		const { ctx } = createMockContext({ mode });
		registerSimplifyCommand(mock.pi, { agentDir: makeTempDir("pi-simplify-agent-") });
		await assert.rejects(
			async () => mock.commands.get("simplify")?.handler("", ctx),
			/需要在 TUI 或 RPC 会话中运行/,
		);
		assert.equal(mock.sentUserMessages.length, 0);
	});
}

test("simplify loads user-level simplify.md and prepends review target", async () => {
	const cwd = makeTempDir("pi-simplify-cwd-");
	const agentDir = makeTempDir("pi-simplify-agent-");
	writePrompt(userSimplifyPromptPath(agentDir), "\n自定义用户级简化提示词。\n");

	const mock = createMockPi();
	const { ctx, notifications } = createMockContext({ mode: "tui", cwd });
	registerSimplifyCommand(mock.pi, { agentDir });

	await mock.commands.get("simplify")?.handler("src/app.ts", ctx);
	assert.equal(notifications.length, 0);
	assert.equal(
		mock.sentUserMessages[0]?.text,
		'审查目标："src/app.ts"\n\n自定义用户级简化提示词。',
	);
});

test("simplify prefers project-level simplify.md only when the project is trusted", async () => {
	const cwd = makeTempDir("pi-simplify-cwd-");
	const agentDir = makeTempDir("pi-simplify-agent-");
	writePrompt(projectSimplifyPromptPath(cwd), "项目级简化提示词");
	writePrompt(userSimplifyPromptPath(agentDir), "用户级简化提示词");

	const untrustedMock = createMockPi();
	const untrusted = createMockContext({ mode: "tui", cwd, isProjectTrusted: () => false });
	registerSimplifyCommand(untrustedMock.pi, { agentDir });
	await untrustedMock.commands.get("simplify")?.handler("", untrusted.ctx);
	assert.equal(untrustedMock.sentUserMessages[0]?.text, "用户级简化提示词");

	const trustedMock = createMockPi();
	const trusted = createMockContext({ mode: "tui", cwd, isProjectTrusted: () => true });
	registerSimplifyCommand(trustedMock.pi, { agentDir });
	await trustedMock.commands.get("simplify")?.handler("", trusted.ctx);
	assert.equal(trustedMock.sentUserMessages[0]?.text, "项目级简化提示词");
});

test("simplify treats whitespace-only project file as absent and falls back to user file", () => {
	const cwd = makeTempDir("pi-simplify-cwd-");
	const agentDir = makeTempDir("pi-simplify-agent-");
	writePrompt(projectSimplifyPromptPath(cwd), "   \n\t  ");
	writePrompt(userSimplifyPromptPath(agentDir), "用户级回退提示词");

	const result = resolveSimplifyPrompt({ cwd, projectTrusted: true, agentDir });
	assert.deepEqual(result.errors, []);
	assert.equal(result.prompt?.scope, "user");
	assert.equal(result.prompt?.text, "用户级回退提示词");
});

test("simplify warns and falls back when a prompt file exceeds the size limit", async () => {
	const cwd = makeTempDir("pi-simplify-cwd-");
	const agentDir = makeTempDir("pi-simplify-agent-");
	writePrompt(projectSimplifyPromptPath(cwd), "a".repeat(MAX_SIMPLIFY_PROMPT_BYTES + 1));

	const mock = createMockPi();
	const { ctx, notifications } = createMockContext({
		mode: "tui",
		cwd,
		isProjectTrusted: () => true,
	});
	registerSimplifyCommand(mock.pi, { agentDir });

	await mock.commands.get("simplify")?.handler("", ctx);
	assert.equal(notifications.length, 1);
	assert.equal(notifications[0]?.level, "warning");
	assert.match(notifications[0]?.message ?? "", /超出.*字节上限/);
	assert.equal(mock.sentUserMessages[0]?.text, defaultCleanupWorkflow);
});
