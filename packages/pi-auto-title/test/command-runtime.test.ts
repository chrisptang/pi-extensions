import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
	createFauxCore,
	fauxAssistantMessage,
	InMemoryCredentialStore,
} from "@earendil-works/pi-ai";
import {
	type AgentSession,
	createAgentSession,
	DefaultResourceLoader,
	type ExtensionContext,
	type ExtensionError,
	getAgentDir,
	ModelRuntime,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { afterAll, beforeAll, test } from "vitest";
import { createMockContext } from "../../../test/support.js";

let session: AgentSession;
let manager: SessionManager;
let workspace: string;
const faux = createFauxCore({
	api: "auto-title-runtime-faux",
	provider: "auto-title-runtime-faux",
	models: [{ id: "haiku" }],
});
const settingsPath = join(getAgentDir(), "pi-auto-title.json");

beforeAll(async () => {
	workspace = await mkdtemp(join(getAgentDir(), "auto-title-runtime-"));
	const modelRuntime = await ModelRuntime.create({
		credentials: new InMemoryCredentialStore(),
		modelsPath: null,
		refreshOnCreate: false,
	});
	modelRuntime.registerProvider(faux.provider, {
		api: faux.api,
		apiKey: "runtime-test",
		streamSimple: faux.streamSimple,
		models: faux.models,
	});
	const model = modelRuntime.getModel(faux.provider, "haiku");
	assert.ok(model);
	await writeFile(
		settingsPath,
		JSON.stringify({ enabled: false, model: `${faux.provider}/haiku` }),
	);
	const settingsManager = SettingsManager.inMemory({
		compaction: { enabled: false },
		retry: { enabled: false },
	});
	const loader = new DefaultResourceLoader({
		cwd: workspace,
		agentDir: getAgentDir(),
		settingsManager,
		noExtensions: true,
		noSkills: true,
		noPromptTemplates: true,
		noThemes: true,
		noContextFiles: true,
		additionalExtensionPaths: [resolve("packages/pi-auto-title/src/index.ts")],
	});
	await loader.reload();
	assert.deepEqual(loader.getExtensions().errors, []);
	assert.equal(loader.getExtensions().extensions.length, 1);
	manager = SessionManager.inMemory(workspace);
	manager.appendMessage({
		role: "user",
		content: "Optimize web performance",
		timestamp: Date.now(),
	});
	const result = await createAgentSession({
		cwd: workspace,
		agentDir: getAgentDir(),
		modelRuntime,
		model,
		resourceLoader: loader,
		sessionManager: manager,
		settingsManager,
		noTools: "all",
	});
	session = result.session;
	assert.deepEqual(result.extensionsResult.errors, []);
});

afterAll(async () => {
	try {
		await session?.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
	} finally {
		session?.dispose();
		if (workspace) await rm(workspace, { recursive: true, force: true });
		await rm(settingsPath, { force: true });
	}
});

test.each(["tui", "rpc", "print", "json"] as const)(
	"real Pi dispatches auto-title commands in %s mode",
	async (mode) => {
		const ui = createMockContext({ mode });
		const errors: ExtensionError[] = [];
		manager.appendSessionInfo("Manual User Name");
		await session.bindExtensions({
			mode,
			onError: (error) => errors.push(error),
		});
		session.extensionRunner.setUIContext(
			mode === "tui" || mode === "rpc" ? (ui.ctx as ExtensionContext).ui : undefined,
			mode,
		);
		const calls = faux.state.callCount;
		const entries = [...manager.getEntries()];
		await session.prompt("/auto-title status");
		assert.deepEqual(manager.getEntries(), entries);
		assert.equal(faux.state.callCount, calls);
		if (mode === "tui" || mode === "rpc") {
			assert.deepEqual(errors, []);
			assert.deepEqual(ui.notifications, [
				{
					message: [
						"Auto-Title Status:",
						"  • Current title: Manual User Name",
						`  • Configured model: ${faux.provider}/haiku`,
						"  • Trigger turn: 2 (Current user turns: 1)",
						"  • Refresh interval: 5 turns",
						"  • Enabled: false",
						"",
						"Usage:",
						"  /auto-title             - Generate a title now",
						"  /auto-title status      - Show status",
						"  /auto-title set <name>  - Set session title",
					].join("\n"),
					level: "info",
				},
			]);
		} else {
			assert.equal(errors.length, 1);
			assert.equal(errors[0]?.extensionPath, "command:auto-title");
			assert.match(errors[0]?.error ?? "", /TUI.*RPC/);
			assert.deepEqual(ui.notifications, []);
		}

		for (const args of ["generate", "now", "unknown", "status extra", "set", "set   "]) {
			const notificationCount: number = ui.notifications.length;
			const errorCount = errors.length;
			await session.prompt(`/auto-title ${args}`);
			assert.equal(manager.getSessionName(), "Manual User Name", args);
			assert.equal(faux.state.callCount, calls, args);
			if (mode === "tui" || mode === "rpc") {
				assert.equal(ui.notifications.length, notificationCount + 1);
				assert.equal(ui.notifications.at(-1)?.level, "error");
				assert.match(ui.notifications.at(-1)?.message ?? "", /^Usage: \/auto-title/);
				assert.equal(errors.length, errorCount);
			} else {
				assert.equal(errors.length, errorCount + 1);
				assert.match(errors.at(-1)?.error ?? "", /^Usage: \/auto-title/);
				assert.equal(ui.notifications.length, notificationCount);
			}
		}

		faux.setResponses([
			fauxAssistantMessage("Web Perf Optimization"),
			fauxAssistantMessage("Web Perf Optimization"),
		]);
		for (const [index, command] of ["/auto-title", "/auto-title   "].entries()) {
			await session.prompt(command);
			assert.equal(manager.getSessionName(), "Web Perf Optimization");
			assert.equal(faux.state.callCount, calls + index + 1);
		}
		await session.prompt("/auto-title set   Manual User Name  ");
		assert.equal(manager.getSessionName(), "Manual User Name");
		assert.equal(faux.state.callCount, calls + 2);
	},
);

test("real Pi exposes only status and set argument completions", async () => {
	const command = session.extensionRunner.getCommand("auto-title");
	assert.ok(command?.getArgumentCompletions);
	assert.deepEqual(await command.getArgumentCompletions(""), [
		{ value: "status", label: "status" },
		{ value: "set", label: "set" },
	]);
	assert.deepEqual(await command.getArgumentCompletions("sta"), [
		{ value: "status", label: "status" },
	]);
	for (const prefix of ["generate", "now", "set ", "status extra"]) {
		assert.equal(await command.getArgumentCompletions(prefix), null);
	}
});
