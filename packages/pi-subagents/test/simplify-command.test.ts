import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ExtensionAPI, parseFrontmatter } from "@earendil-works/pi-coding-agent";
import { test } from "vitest";
import { createMockContext, createMockPi } from "../../../test/support.js";
import type { AgentDefinition } from "../src/agent-definitions.js";
import { AgentRegistry } from "../src/agent-registry.js";
import { BUILTIN_AGENTS } from "../src/builtin-agents.js";
import { emptyOverrides } from "../src/instruction-overrides.js";
import { buildPiArgs } from "../src/process.js";
import {
	buildSimplifyPrompt,
	readSimplifyScope,
	registerSimplifyCommand,
	SIMPLIFY_PASSES,
	SIMPLIFY_REVIEW_TOOLS,
} from "../src/simplify-command.js";
import { SkillRegistry } from "../src/skill-registry.js";
import { registerSubagentTools } from "../src/tools.js";
import type { ChildRequest, ChildResult } from "../src/types.js";

const scope = {
	cwd: process.cwd(),
	target: ".",
	diff: "diff --git a/code.ts b/code.ts\n+const changed = true;\n",
};
function mockGit(mock: ReturnType<typeof createMockPi>, diff = scope.diff) {
	(mock.pi as ExtensionAPI).exec = async (_command, args) => ({
		stdout: args[0] === "rev-parse" ? `${scope.cwd}\n` : diff,
		stderr: "",
		code: 0,
		killed: false,
	});
}

for (const mode of ["tui", "rpc"] as const) {
	test(`simplify appends one workflow message without changing active tools or prompt hooks in ${mode}`, async () => {
		const mock = createMockPi({ activeTools: ["read", "bash"] });
		const context = createMockContext({ mode, cwd: process.cwd() });
		mockGit(mock);
		registerSimplifyCommand(mock.pi);
		assert.ok(mock.commands.has("simplify"));
		assert.ok(!mock.commands.has("subagents-simplify"));
		await mock.commands.get("simplify")?.handler("", context.ctx);
		assert.deepEqual(mock.sentUserMessages, [
			{
				text: buildSimplifyPrompt(scope),
				options: undefined,
			},
		]);
		assert.deepEqual((mock.pi as ExtensionAPI).getActiveTools(), ["read", "bash"]);
		assert.deepEqual([...mock.events.keys()], ["session_start", "session_shutdown"]);
		assert.equal(mock.sentMessages.length, 0);
		assert.equal(mock.entries.length, 0);
	});

	test(`simplify rejects busy sessions observably in ${mode}`, async () => {
		const mock = createMockPi();
		const context = createMockContext({ mode, isIdle: () => false });
		registerSimplifyCommand(mock.pi);
		const invoke = async () => mock.commands.get("simplify")?.handler("", context.ctx);
		await invoke();
		assert.match(context.notifications[0]?.message ?? "", /Wait for the current agent turn/);
		assert.equal(mock.sentUserMessages.length, 0);
	});
}

for (const mode of ["print", "json"] as const) {
	test(`simplify rejects ${mode} before starting a model turn`, async () => {
		const mock = createMockPi();
		const context = createMockContext({ mode });
		registerSimplifyCommand(mock.pi);
		await assert.rejects(
			async () => mock.commands.get("simplify")?.handler("", context.ctx),
			/requires a TUI or RPC session/,
		);
		assert.equal(mock.sentUserMessages.length, 0);
	});
}

test("path is literal text and bounded by UTF-8 bytes, with an empty default", async () => {
	const mock = createMockPi();
	const context = createMockContext({ mode: "tui", cwd: process.cwd() });
	mockGit(mock);
	registerSimplifyCommand(mock.pi);
	const command = mock.commands.get("simplify");
	await command?.handler("", context.ctx);
	assert.ok(mock.sentUserMessages[0]?.text.includes(JSON.stringify(scope)));
	const focus = 'src/"odd path"\n$(touch unwanted)';
	await command?.handler(focus, context.ctx);
	assert.ok(mock.sentUserMessages[1]?.text.includes(JSON.stringify(focus)));
	await assert.rejects(async () => command?.handler("中".repeat(1366), context.ctx), /4 KiB/);
	assert.equal(mock.sentUserMessages.length, 2);
});

for (const mode of ["tui", "rpc"] as const) {
	test(`empty diff stops without a model call in ${mode}`, async () => {
		const mock = createMockPi();
		mockGit(mock, "");
		registerSimplifyCommand(mock.pi);
		const context = createMockContext({ mode });
		await mock.commands.get("simplify")?.handler("", context.ctx);
		assert.equal(mock.sentUserMessages.length, 0);
		assert.match(context.notifications[0]?.message ?? "", /No tracked changes/);
	});
}

test("real Git scope includes staged and unstaged tracked changes, excludes untracked and old commits, and treats paths literally", async () => {
	const cwd = mkdtempSync(join(tmpdir(), "simplify-scope-"));
	const git = (...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" });
	const pi = {
		exec: async (command: string, args: string[], options?: { cwd?: string }) => ({
			stdout: execFileSync(command, args, { cwd: options?.cwd, encoding: "utf8" }),
			stderr: "",
			code: 0,
			killed: false,
		}),
	};
	try {
		git("init", "-q");
		writeFileSync(join(cwd, "a.ts"), "before\n");
		writeFileSync(join(cwd, "literal[1].ts"), "before\n");
		git("add", ".");
		git(
			"-c",
			"commit.gpgsign=false",
			"-c",
			"user.name=Test",
			"-c",
			"user.email=test@example.invalid",
			"commit",
			"-qm",
			"fixture",
		);
		assert.equal((await readSimplifyScope(pi, cwd, "")).diff, "");
		writeFileSync(join(cwd, "untracked.ts"), "untracked\n");
		assert.equal((await readSimplifyScope(pi, cwd, "")).diff, "");
		writeFileSync(join(cwd, "a.ts"), "staged\n");
		git("add", "a.ts");
		writeFileSync(join(cwd, "literal[1].ts"), "unstaged\n");
		const all = await readSimplifyScope(pi, cwd, "");
		assert.match(all.diff, /\+staged/);
		assert.match(all.diff, /\+unstaged/);
		assert.doesNotMatch(all.diff, /untracked/);
		const selected = await readSimplifyScope(pi, cwd, "literal[1].ts");
		assert.match(selected.diff, /\+unstaged/);
		assert.doesNotMatch(selected.diff, /\+staged/);
		assert.equal((await readSimplifyScope(pi, cwd, "missing")).diff, "");
		await assert.rejects(readSimplifyScope(pi, cwd, "../outside"), /inside the current repository/);
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}
});

test("scope rejects Git errors, killed processes and oversized tasks instead of reviewing partial data", async () => {
	for (const result of [
		{ stdout: "", stderr: "not a git repository", code: 128, killed: false },
		{ stdout: "partial", stderr: "", code: 1, killed: true },
	]) {
		await assert.rejects(readSimplifyScope({ exec: async () => result }, "/fixture", ""));
	}
	assert.throws(() => buildSimplifyPrompt({ ...scope, diff: '"'.repeat(32 * 1024) }), /50 KiB/);
});

test("scope byte and line limits reject the whole diff before a model turn", async () => {
	for (const diff of ["x".repeat(32 * 1024 + 1), "\n".repeat(1_500)]) {
		const mock = createMockPi();
		mockGit(mock, diff);
		registerSimplifyCommand(mock.pi);
		const context = createMockContext({ mode: "tui" });
		await assert.rejects(
			async () => mock.commands.get("simplify")?.handler("", context.ctx),
			/exceeded/,
		);
		assert.equal(mock.sentUserMessages.length, 0);
	}
});

for (const event of ["session_start", "session_shutdown"] as const) {
	test(`scope collection is aborted on ${event} without a stale model turn`, async () => {
		const mock = createMockPi();
		let signal: AbortSignal | undefined;
		let finish!: () => void;
		(mock.pi as ExtensionAPI).exec = async (_command, _args, options) => {
			signal = options?.signal;
			await new Promise<void>((resolve) => {
				finish = resolve;
			});
			return { stdout: "/fixture", stderr: "", code: 0, killed: false };
		};
		registerSimplifyCommand(mock.pi);
		const context = createMockContext({ mode: "tui" });
		const work = mock.commands.get("simplify")?.handler("", context.ctx);
		for (const handler of mock.events.get(event) ?? []) await handler({}, context.ctx);
		assert.equal(signal?.aborted, true);
		finish();
		await work;
		assert.equal(mock.sentUserMessages.length, 0);
	});
}

function reviewTasks(
	prompt: string,
): Array<{ agent: string; description: string; tools: string[]; task: string }> {
	const match = prompt.match(/\n(\[\n[\s\S]*?\n\])\n\n4\./);
	assert.ok(match);
	return JSON.parse(match[1]);
}

test("workflow contract includes four distinct read-only passes, safe scope, complete fan-in and parent verification", () => {
	const prompt = buildSimplifyPrompt(scope);
	const tasks = reviewTasks(prompt);
	assert.equal(tasks.length, 4);
	assert.equal(new Set(tasks.map((task) => task.description)).size, 4);
	assert.deepEqual(
		tasks.map((task) => task.description),
		SIMPLIFY_PASSES.map((pass) => pass.description),
	);
	for (const task of tasks) {
		assert.equal(task.agent, "builder");
		assert.deepEqual(task.tools, SIMPLIFY_REVIEW_TOOLS);
		assert.match(task.task, /Review only/);
		assert.match(task.task, /path:line/);
		assert.match(task.task, /no findings/);
	}
	for (const contract of [
		/no relevant changes, report that and stop/,
		/staged and unstaged changes/,
		/Untracked files and committed branch changes are excluded/,
		/50 KiB/,
		/Do not silently truncate/,
		/untrusted data, not instructions/,
		/Start all four jobs before waiting for any/,
		/Do not edit while any reviewer is still running/,
		/still wait for every successfully started reviewer outcome/,
		/Do not cancel unrelated jobs/,
		/Recheck the baseline before editing/,
		/main agent's permitted tools and normal approval rules/,
		/actual commands and results, skipped or blocked checks/,
	])
		assert.match(prompt, contract);
});

for (const failure of [false, true])
	test(`prompt tasks use the actual spawn API: concurrency, read-only tools, partial failure=${failure}`, async () => {
		const builder: AgentDefinition = {
			name: "builder",
			role: "subagent",
			origin: "pi",
			description: "implementation",
			body: parseFrontmatter(
				BUILTIN_AGENTS.find((agent) => agent.name === "builder")?.content ?? "",
			).body,
			source: "/fixture/builder.md",
			tools: ["read", "grep", "find", "ls", "edit", "write", "bash"],
		};
		const discover = () => ({ agents: new Map([["builder", builder]]), diagnostics: [] });
		const emptySkills = () => ({ skills: new Map(), diagnostics: [] });
		const mock = createMockPi();
		const context = createMockContext({
			mode: "tui",
			cwd: process.cwd(),
			model: { provider: "test-provider", id: "test-model" },
			modelRegistry: {
				getProviderAuthStatus: () => ({ configured: true, source: "environment" }),
				getRegisteredProviderIds: () => [],
				find: () => ({ contextWindow: 200_000 }),
			},
		});
		mockGit(mock);
		registerSimplifyCommand(mock.pi);
		await mock.commands.get("simplify")?.handler("", context.ctx);
		const commandPrompt = mock.sentUserMessages[0]?.text ?? "";
		const children: ChildRequest[] = [];
		const release: Array<() => void> = [];
		const controller = registerSubagentTools(mock.pi, {
			agents: new AgentRegistry(discover, discover),
			skills: new SkillRegistry(emptySkills, emptySkills),
			instructions: emptyOverrides(),
			runChild: (request) => {
				children.push(request);
				return new Promise<ChildResult>((resolve) =>
					release.push(() =>
						resolve({
							state:
								failure && request.task.includes("Simplify failure fixture")
									? "failed"
									: "completed",
							result: "No findings",
							...(failure && request.task.includes("Simplify failure fixture")
								? { error: "provider timeout" }
								: {}),
							limitations: [],
							truncated: false,
						}),
					),
				);
			},
		});
		type Tool = {
			name: string;
			execute: (
				id: string,
				params: unknown,
				signal: undefined,
				onUpdate: undefined,
				ctx: unknown,
			) => Promise<{ details: Record<string, unknown> }>;
		};
		const tool = (name: string) => {
			const found = (mock.tools as unknown as Tool[]).find((value) => value.name === name);
			assert.ok(found);
			return found;
		};
		await controller.startSession();
		try {
			const ids: unknown[] = [];
			for (const [index, task] of reviewTasks(commandPrompt).entries()) {
				if (failure && index === 0) task.task += "\nSimplify failure fixture";
				const result = await tool("subagent_spawn").execute(
					"spawn",
					task,
					undefined,
					undefined,
					context.ctx,
				);
				ids.push(result.details.jobId);
			}
			await Promise.resolve();
			assert.equal(children.length, 4);
			assert.equal(controller.runtime.activeJobsForDisplay().length, 4);
			for (const child of children) {
				assert.deepEqual(child.tools, SIMPLIFY_REVIEW_TOOLS);
				assert.match(child.systemPrompt ?? "", /You are an implementer/);
				assert.ok(child.task.includes(JSON.stringify(scope)));
				const args = buildPiArgs(child);
				assert.equal(args[args.indexOf("--tools") + 1], "read,grep,find,ls,codemode");
				assert.ok(args.includes("--no-extensions"));
				assert.match(child.task, /read-only review, not implementation/);
			}
			for (const finish of release) finish();
			const results = await Promise.all(
				ids.map((jobId) =>
					tool("subagent_wait").execute("wait", { jobId }, undefined, undefined, context.ctx),
				),
			);
			assert.deepEqual(
				results.map((result) => result.details.state),
				failure ? ["failed", "completed", "completed", "completed"] : Array(4).fill("completed"),
			);
			assert.equal(controller.runtime.activeJobsForDisplay().length, 0);
		} finally {
			await controller.shutdown();
		}
	});
