import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Api, Model } from "@earendil-works/pi-ai";
import type {
	KeybindingsManager as AppKeybindingsManager,
	CustomEditor,
	ExtensionAPI,
	ExtensionCommandContext,
	ExtensionContext,
	SessionEntry,
} from "@earendil-works/pi-coding-agent";
import {
	type EditorTheme,
	KeybindingsManager,
	type KeyId,
	type TUI,
	TUI_KEYBINDINGS,
} from "@earendil-works/pi-tui";
import { createTuiHarness } from "@narumitw/pi-tui-kit/testing";

const TEST_KEYBINDINGS = {
	...TUI_KEYBINDINGS,
	"app.interrupt": { defaultKeys: "escape" as KeyId },
	"app.exit": { defaultKeys: "ctrl+d" as KeyId },
	"app.clear": { defaultKeys: "ctrl+c" as KeyId },
	"app.clipboard.pasteImage": { defaultKeys: "ctrl+v" as KeyId },
};

function makeKeybindings(): AppKeybindingsManager {
	return new KeybindingsManager(TEST_KEYBINDINGS) as unknown as AppKeybindingsManager;
}

import { afterEach, describe, expect, it, vi } from "vitest";
import { extractBranchConversation } from "../src/context.js";
import {
	buildDefaultSystemPrompt,
	cleanSuggestion,
	generateSuggestion,
	resolveSuggestionModel,
} from "../src/generator.js";
import { showPromptSuggestionMenu } from "../src/menu.js";
import { userPromptPath, writeScopePromptFile } from "../src/prompt-file.js";
import promptSuggestion from "../src/prompt-suggestion.js";
import {
	DEFAULT_MAX_OUTPUT_TOKENS,
	DEFAULT_SETTINGS,
	updateSettingsFile,
	userSettingsPath,
} from "../src/settings.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

afterEach(async () => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) await rm(dir, { recursive: true, force: true });
	}
});

const plainEditorTheme: EditorTheme = {
	borderColor: (value) => value,
	selectList: {
		selectedPrefix: (value) => value,
		selectedText: (value) => value,
		description: (value) => value,
		scrollInfo: (value) => value,
		noMatch: (value) => value,
	},
};

function makeModel(provider: string, id: string): Model<Api> {
	return { provider, id, name: id } as unknown as Model<Api>;
}

function userEntry(id: string, content: unknown): SessionEntry {
	return {
		type: "message",
		id,
		parentId: null,
		timestamp: "2026-01-01T00:00:00Z",
		message: { role: "user", content },
	} as unknown as SessionEntry;
}

function assistantEntry(id: string, content: unknown, stopReason = "stop"): SessionEntry {
	return {
		type: "message",
		id,
		parentId: null,
		timestamp: "2026-01-01T00:00:00Z",
		message: { role: "assistant", content, stopReason },
	} as unknown as SessionEntry;
}

function createHarness(options: {
	agentDir: string;
	cwd: string;
	mode?: "tui" | "rpc" | "print";
	hasUI?: boolean;
	projectTrusted?: boolean;
	entries?: SessionEntry[];
	leafId?: string | null;
	availableModels?: Model<Api>[];
	currentModel?: Model<Api>;
}) {
	const handlers = new Map<string, Array<(event: unknown, ctx: ExtensionContext) => unknown>>();
	const commands = new Map<
		string,
		{ handler: (args: string, ctx: ExtensionCommandContext) => Promise<void> }
	>();
	const notifications: Array<{ message: string; level: string }> = [];
	const tasks: Promise<void>[] = [];
	let editorFactory: Parameters<ExtensionContext["ui"]["setEditorComponent"]>[0];
	let editor: CustomEditor | undefined;
	let idle = true;
	let pending = false;
	let leafId: string | null = options.leafId ?? "leaf-1";
	let entries = options.entries ?? [];
	const currentModel = options.currentModel ?? makeModel("anthropic", "claude-sonnet-4-5");
	const availableModels = options.availableModels ?? [
		makeModel("anthropic", "claude-haiku-4-5"),
		currentModel,
	];
	const mode = options.mode ?? "tui";
	const hasUI = options.hasUI ?? mode !== "print";
	const tui = {
		terminal: { columns: 80, rows: 24 },
		requestRender: vi.fn(),
	} as unknown as TUI;
	const kb = makeKeybindings();

	const pi = {
		on(event: string, handler: (event: unknown, ctx: ExtensionContext) => unknown) {
			const list = handlers.get(event) ?? [];
			list.push(handler);
			handlers.set(event, list);
		},
		registerCommand(
			name: string,
			spec: { handler: (args: string, ctx: ExtensionCommandContext) => Promise<void> },
		) {
			commands.set(name, spec);
		},
	} as unknown as ExtensionAPI;

	const ctx = {
		mode,
		hasUI,
		cwd: options.cwd,
		model: currentModel,
		isIdle: () => idle,
		hasPendingMessages: () => pending,
		isProjectTrusted: () => options.projectTrusted ?? true,
		sessionManager: {
			getBranch: () => entries,
			getLeafId: () => leafId,
		},
		modelRegistry: {
			find: (provider: string, id: string) =>
				availableModels.find((model) => model.provider === provider && model.id === id),
			hasConfiguredAuth: (model: Model<Api>) => availableModels.includes(model),
			getAvailable: () => availableModels,
			getAll: () => availableModels,
			streamSimple: vi.fn(),
		},
		ui: {
			theme: { fg: (_color: string, text: string) => text },
			notify: (message: string, level: string) => {
				notifications.push({ message, level });
			},
			getEditorComponent: () => editorFactory,
			setEditorComponent: (factory: typeof editorFactory) => {
				editorFactory = factory;
				editor = factory ? (factory(tui, plainEditorTheme, kb) as CustomEditor) : undefined;
			},
			getEditorText: () => editor?.getText() ?? "",
			setEditorText: (text: string) => {
				editor?.setText(text);
			},
			custom: vi.fn(),
			editor: vi.fn(),
		},
	} as unknown as ExtensionCommandContext;

	return {
		pi,
		ctx,
		notifications,
		tasks,
		getEditor: () => editor,
		setIdle: (value: boolean) => {
			idle = value;
		},
		setPending: (value: boolean) => {
			pending = value;
		},
		setLeafId: (value: string | null) => {
			leafId = value;
		},
		setEntries: (value: SessionEntry[]) => {
			entries = value;
		},
		emit: (eventName: string, event: unknown = {}) => {
			const list = handlers.get(eventName) ?? [];
			return list.map((handler) => handler(event, ctx));
		},
		runCommand: async (args = "") => {
			const command = commands.get("prompt-suggestion");
			if (!command) throw new Error("command not registered");
			await command.handler(args, ctx);
		},
		flushTasks: async () => {
			while (tasks.length > 0) {
				const pendingBatch = tasks.splice(0, tasks.length);
				await Promise.all(pendingBatch);
			}
		},
	};
}

describe("branch context, suggestion cleaning, and model resolution", () => {
	it("counts only non-empty user messages including images and ignores toolResult/custom entries", () => {
		const snapshot = extractBranchConversation([
			userEntry("u1", "   "),
			userEntry("u2", [{ type: "image", data: "abc", mimeType: "image/png" }]),
			{ type: "custom", id: "c1" } as unknown as SessionEntry,
			{
				type: "message",
				id: "t1",
				message: { role: "toolResult", content: "ok" },
			} as unknown as SessionEntry,
			assistantEntry("a1", [
				{ type: "toolCall", name: "read" },
				{ type: "text", text: "Checked the screenshot." },
			]),
			userEntry("u3", "Fix the header alignment"),
			assistantEntry("a2", "Updated the header margin.", "stop"),
		]);
		expect(snapshot.userMessageCount).toBe(2);
		expect(snapshot.lastAssistantStopReason).toBe("stop");
		expect(snapshot.contextText).toContain("[Attached image]");
		expect(snapshot.contextText).toContain("[Tools called: read]");
		expect(snapshot.contextText).toContain("Updated the header margin.");
	});

	it("selects up to 10 most recent turns newest-first within 100K chars by default and honors context flags", () => {
		const twelveTurns: SessionEntry[] = [];
		for (let turn = 1; turn <= 12; turn += 1) {
			twelveTurns.push(userEntry(`u${turn}`, `User turn ${turn}`));
			twelveTurns.push(assistantEntry(`a${turn}`, `Assistant reply ${turn}`));
		}
		const defaultSnapshot = extractBranchConversation(twelveTurns);
		expect(defaultSnapshot.userMessageCount).toBe(12);
		expect(defaultSnapshot.contextText).not.toContain("User turn 2");
		expect(defaultSnapshot.contextText).toContain("User turn 3");
		expect(defaultSnapshot.contextText).toContain("Assistant reply 12");
		expect(defaultSnapshot.contextText.indexOf("User turn 3")).toBeLessThan(
			defaultSnapshot.contextText.indexOf("Assistant reply 12"),
		);

		// Long messages are not clipped at legacy 600/1200/3000 limits inside the 100K budget.
		const longReply = "x".repeat(12_000);
		const longSnapshot = extractBranchConversation([
			userEntry("u1", "Explain in detail"),
			assistantEntry("a1", longReply),
		]);
		expect(longSnapshot.contextText).toContain(longReply);

		// Configurable flags control images, tool names, cap, tool results, and maxContextChars.
		const entries: SessionEntry[] = [
			userEntry("u1", [{ type: "image", data: "abc", mimeType: "image/png" }]),
			assistantEntry("a1", [
				{ type: "toolCall", name: "read" },
				{ type: "toolCall", name: "grep" },
				{ type: "text", text: "Looked up files." },
			]),
			{
				type: "message",
				id: "t1",
				message: { role: "toolResult", toolName: "read", content: "file payload" },
			} as unknown as SessionEntry,
			userEntry("u2", "Continue"),
		];
		const customized = extractBranchConversation(entries, {
			maxTurns: 2,
			includeImagePlaceholders: false,
			includeToolNames: true,
			maxToolNamesPerMessage: 1,
			includeToolResults: true,
		});
		expect(customized.userMessageCount).toBe(2);
		expect(customized.contextText).not.toContain("[Attached image]");
		expect(customized.contextText).toContain("[Tools called: read]");
		expect(customized.contextText).not.toContain("grep");
		expect(customized.contextText).toContain("Tool (read): file payload");

		const noTools = extractBranchConversation(entries, { includeToolNames: false });
		expect(noTools.contextText).not.toContain("[Tools called:");
		expect(noTools.contextText).not.toContain("file payload");
	});

	it("strips terminal controls without truncating length or dropping lines, and filters silence sentinels", () => {
		expect(cleanSuggestion("```text\nLine one\nLine two\n```")).toBe("Line one\nLine two");
		expect(cleanSuggestion("```ts\na\n```\n\n```ts\nb\n```")).toBe(
			"```ts\na\n```\n\n```ts\nb\n```",
		);
		expect(cleanSuggestion("\x1b[32mLine 1\x1b[0m\n\x1b[31mLine 2\x1b[0m")).toBe("Line 1\nLine 2");
		expect(cleanSuggestion("NONE")).toBeUndefined();
		expect(cleanSuggestion("无需。")).toBeUndefined();

		const longChinese = "继续完善这项功能并补充边界测试。".repeat(40);
		expect(cleanSuggestion(longChinese)).toBe(longChinese);
	});

	it("uses the current session model directly unless an explicit authenticated override is configured", () => {
		const sonnet = makeModel("anthropic", "claude-sonnet-4-5");
		const flash = makeModel("google", "gemini-2.5-flash");
		const unauth = makeModel("openai", "gpt-5-mini");
		const registry = {
			find: (provider: string, id: string) =>
				[sonnet, flash, unauth].find((m) => m.provider === provider && m.id === id),
			hasConfiguredAuth: (model: Model<Api>) => model !== unauth,
		};

		// Default goes straight to currentModel without selecting lightweight models.
		expect(resolveSuggestionModel({ currentModel: sonnet, modelRegistry: registry })).toEqual({
			model: sonnet,
			source: "current",
			warning: undefined,
		});

		expect(
			resolveSuggestionModel({
				configuredModel: "google/gemini-2.5-flash",
				currentModel: sonnet,
				modelRegistry: registry,
			}),
		).toEqual({ model: flash, source: "configured" });

		const fallback = resolveSuggestionModel({
			configuredModel: "openai/gpt-5-mini",
			currentModel: sonnet,
			modelRegistry: registry,
		});
		expect(fallback.model).toBe(sonnet);
		expect(fallback.source).toBe("current");
		expect(fallback.warning).toContain("current session model");
	});

	it("passes maxOutputTokens (default 16384) and guides length via the system prompt without truncating", async () => {
		const longReply = "Run the full suite and inspect every single change. ".repeat(12).trim();
		const streamSimple = vi.fn(() => ({
			result: async () => ({ role: "assistant", content: longReply, stopReason: "stop" }),
		}));
		const model = makeModel("anthropic", "claude-sonnet-4-5");

		const output = await generateSuggestion({
			model,
			modelRegistry: { streamSimple },
			conversationContext: "User: hi\n\nAssistant: hello",
			maxChars: 150,
		});
		expect(output).toBe(longReply);
		const firstCall = streamSimple.mock.calls[0] as unknown as [
			Model<Api>,
			{ systemPrompt?: string },
			{ maxTokens?: number },
		];
		expect(firstCall[1].systemPrompt).toBe(buildDefaultSystemPrompt(150));
		expect(firstCall[2].maxTokens).toBe(DEFAULT_MAX_OUTPUT_TOKENS);

		await generateSuggestion({
			model,
			modelRegistry: { streamSimple },
			conversationContext: "User: hi",
			systemPrompt: "Exact custom prompt",
			maxOutputTokens: 24_000,
		});
		const secondCall = streamSimple.mock.calls[1] as unknown as [
			Model<Api>,
			{ systemPrompt?: string },
			{ maxTokens?: number },
		];
		expect(secondCall[1].systemPrompt).toBe("Exact custom prompt");
		expect(secondCall[2].maxTokens).toBe(24_000);
	});
});

describe("extension lifecycle and stale-result guards", () => {
	it("waits until more than one user message, returns synchronously from agent_settled, and deduplicates by leafId", async () => {
		const agentDir = await makeTempDir("pi-ps-agent-");
		const cwd = await makeTempDir("pi-ps-cwd-");
		let resolveCall!: (value: string | undefined) => void;
		const generateSpy = vi.fn(
			() =>
				new Promise<string | undefined>((resolve) => {
					resolveCall = resolve;
				}),
		);

		const harness = createHarness({
			agentDir,
			cwd,
			leafId: "leaf-1",
			entries: [userEntry("u1", "Hello"), assistantEntry("a1", "Hi!")],
		});
		promptSuggestion(harness.pi, {
			agentDir,
			generateSuggestion: generateSpy,
			onTaskCreated: (task) => harness.tasks.push(task),
		});

		harness.emit("session_start");
		await harness.flushTasks();

		// Only 1 user message -> does not invoke generator.
		harness.emit("agent_settled", { type: "agent_settled", aborted: false });
		await harness.flushTasks();
		expect(generateSpy).not.toHaveBeenCalled();

		// 2 user messages -> fire-and-forget (returns undefined, not a Promise).
		harness.setEntries([
			userEntry("u1", "Hello"),
			assistantEntry("a1", "Hi!"),
			userEntry("u2", "Implement feature X"),
			assistantEntry("a2", "Done implementing feature X."),
		]);
		harness.setLeafId("leaf-2");
		const returnValues = harness.emit("agent_settled", { type: "agent_settled", aborted: false });
		expect(returnValues).toEqual([undefined]);

		await vi.waitFor(() => expect(generateSpy).toHaveBeenCalledTimes(1));
		resolveCall("Run the test suite to verify feature X");
		await harness.flushTasks();

		// Ghost text is rendered and accepted via Tab.
		const editor = harness.getEditor();
		expect(editor).toBeDefined();
		editor?.handleInput("\t");
		expect(editor?.getText()).toBe("Run the test suite to verify feature X");

		// Duplicate agent_settled on the same leafId does not regenerate.
		editor?.setText("");
		harness.emit("agent_settled", { type: "agent_settled", aborted: false });
		await harness.flushTasks();
		expect(generateSpy).toHaveBeenCalledTimes(1);
	});

	it("passes custom Markdown system prompt file and honors skipOnAbort", async () => {
		const agentDir = await makeTempDir("pi-ps-agent-");
		const cwd = await makeTempDir("pi-ps-cwd-");
		await writeScopePromptFile(userPromptPath(agentDir), "Always respond in concise Japanese.");
		const generateSpy = vi.fn(async (_opts: { systemPrompt?: string }) => "テストを実行して");

		const harness = createHarness({
			agentDir,
			cwd,
			leafId: "leaf-abort",
			entries: [
				userEntry("u1", "First"),
				assistantEntry("a1", "Reply"),
				userEntry("u2", "Second"),
				assistantEntry("a2", "Partial"),
			],
		});
		promptSuggestion(harness.pi, {
			agentDir,
			generateSuggestion: generateSpy,
			onTaskCreated: (task) => harness.tasks.push(task),
		});
		harness.emit("session_start");
		await harness.flushTasks();

		// Default skipOnAbort=true ignores aborted settle.
		harness.emit("agent_settled", { type: "agent_settled", aborted: true });
		await harness.flushTasks();
		expect(generateSpy).not.toHaveBeenCalled();

		await updateSettingsFile({ skipOnAbort: false }, { settingsPath: userSettingsPath(agentDir) });
		harness.emit("agent_settled", { type: "agent_settled", aborted: true });
		await harness.flushTasks();
		expect(generateSpy).toHaveBeenCalledTimes(1);
		expect(generateSpy.mock.calls[0]?.[0]?.systemPrompt).toBe(
			"Always respond in concise Japanese.",
		);
	});

	it("aborts and drops stale suggestions when user starts typing, agent restarts, tree switches, or UI prompt opens", async () => {
		const agentDir = await makeTempDir("pi-ps-agent-");
		const cwd = await makeTempDir("pi-ps-cwd-");
		const signals: AbortSignal[] = [];
		let finish!: (value: string | undefined) => void;
		const generateSpy = vi.fn(
			(opts: { signal?: AbortSignal }) =>
				new Promise<string | undefined>((resolve) => {
					if (opts.signal) signals.push(opts.signal);
					finish = resolve;
				}),
		);

		const harness = createHarness({
			agentDir,
			cwd,
			leafId: "leaf-2",
			entries: [
				userEntry("u1", "One"),
				assistantEntry("a1", "A1"),
				userEntry("u2", "Two"),
				assistantEntry("a2", "A2"),
			],
		});
		promptSuggestion(harness.pi, {
			agentDir,
			generateSuggestion: generateSpy,
			onTaskCreated: (task) => harness.tasks.push(task),
		});
		harness.emit("session_start");
		await harness.flushTasks();

		const triggers = [
			() => harness.emit("agent_start"),
			() => harness.emit("input"),
			() => harness.emit("session_tree"),
			() => {
				harness.emit("ui_prompt_start");
				harness.emit("ui_prompt_end");
			},
			() => harness.getEditor()?.handleInput("a"),
		];

		for (let i = 0; i < triggers.length; i += 1) {
			harness.getEditor()?.setText("");
			harness.setLeafId(`leaf-${i + 10}`);
			harness.emit("agent_settled", { type: "agent_settled", aborted: false });
			await vi.waitFor(() => expect(generateSpy).toHaveBeenCalledTimes(i + 1));
			triggers[i]?.();
			expect(signals[i]?.aborted).toBe(true);
			finish("Stale suggestion");
			await harness.flushTasks();
			if (harness.getEditor()?.getText() === "") {
				harness.getEditor()?.handleInput("\t");
				expect(harness.getEditor()?.getText()).toBe("");
			}
		}

		await Promise.all(harness.emit("session_shutdown"));
	});

	it("stays inactive in non-TUI modes and enforces /prompt-suggestion mode and argument contracts", async () => {
		const agentDir = await makeTempDir("pi-ps-agent-");
		const cwd = await makeTempDir("pi-ps-cwd-");
		const generateSpy = vi.fn();

		const rpc = createHarness({ agentDir, cwd, mode: "rpc", hasUI: true });
		promptSuggestion(rpc.pi, { agentDir, generateSuggestion: generateSpy });
		rpc.emit("session_start");
		expect(rpc.getEditor()).toBeUndefined();
		await rpc.runCommand("unexpected");
		expect(rpc.notifications.at(-1)?.level).toBe("error");
		await rpc.runCommand("");
		expect(rpc.notifications.at(-1)?.level).toBe("info");
		expect(rpc.notifications.at(-1)?.message).toContain("Prompt Suggestion");

		const print = createHarness({ agentDir, cwd, mode: "print", hasUI: false });
		promptSuggestion(print.pi, { agentDir, generateSuggestion: generateSpy });
		await expect(print.runCommand("arg")).rejects.toThrow(/does not accept arguments/);
		await expect(print.runCommand("")).rejects.toThrow(
			/requires an interactive TUI or RPC session/,
		);
	});

	it("immediately clears active ghost text when disabled from the menu and supports manual generation", async () => {
		const agentDir = await makeTempDir("pi-ps-agent-");
		const cwd = await makeTempDir("pi-ps-cwd-");
		const generateSpy = vi.fn(async () => "Fresh suggestion");
		let capturedOnSettingsChanged:
			| Parameters<typeof showPromptSuggestionMenu>[1]["onSettingsChanged"]
			| undefined;

		const harness = createHarness({
			agentDir,
			cwd,
			leafId: "leaf-1",
			entries: [userEntry("u1", "Only one user turn"), assistantEntry("a1", "Done.")],
		});
		promptSuggestion(harness.pi, {
			agentDir,
			generateSuggestion: generateSpy,
			onTaskCreated: (task) => harness.tasks.push(task),
			showMenu: async (_ctx, options) => {
				capturedOnSettingsChanged = options.onSettingsChanged;
				return "generate";
			},
		});
		harness.emit("session_start");
		await harness.flushTasks();

		// Manual trigger works even with 1 user message.
		await harness.runCommand("");
		await harness.flushTasks();
		expect(generateSpy).toHaveBeenCalledTimes(1);

		// Lowering target maxChars does not clear an already displayed suggestion.
		const editor = harness.getEditor();
		expect(editor).toBeDefined();
		capturedOnSettingsChanged?.({
			settings: { ...DEFAULT_SETTINGS, maxChars: 20 },
			user: { kind: "loaded", path: userSettingsPath(agentDir), settings: { maxChars: 20 } },
			overriddenByProject: [],
			warnings: [],
		});
		expect(editor?.render(40)[1]).toContain("Fresh");

		// Disabling via menu immediately clears the visible suggestion.
		capturedOnSettingsChanged?.({
			settings: { ...DEFAULT_SETTINGS, enabled: false },
			user: { kind: "loaded", path: userSettingsPath(agentDir), settings: { enabled: false } },
			overriddenByProject: [],
			warnings: [],
		});
		editor?.handleInput("\t");
		expect(editor?.getText()).toBe("");
	});

	it("forwards configured context options and maxOutputTokens from settings JSON", async () => {
		const agentDir = await makeTempDir("pi-ps-agent-");
		const cwd = await makeTempDir("pi-ps-cwd-");
		await updateSettingsFile(
			{
				maxTurns: 1,
				maxContextChars: 50_000,
				maxChars: 120,
				maxOutputTokens: 24_576,
				includeToolResults: true,
			},
			{ settingsPath: userSettingsPath(agentDir) },
		);
		const generateSpy = vi.fn(
			async (_opts: {
				conversationContext: string;
				maxChars?: number;
				maxOutputTokens?: number;
				model: Model<Api>;
			}) => "Follow-up",
		);
		const harness = createHarness({
			agentDir,
			cwd,
			leafId: "leaf-cfg",
			entries: [
				userEntry("u1", "Older turn to exclude"),
				assistantEntry("a1", "Older reply"),
				userEntry("u2", "Latest turn"),
				{
					type: "message",
					id: "t2",
					message: { role: "toolResult", toolName: "bash", content: "all green" },
				} as unknown as SessionEntry,
				assistantEntry("a2", "Latest reply"),
			],
		});
		promptSuggestion(harness.pi, {
			agentDir,
			generateSuggestion: generateSpy,
			onTaskCreated: (task) => harness.tasks.push(task),
		});
		harness.emit("session_start");
		await harness.flushTasks();
		harness.emit("agent_settled", { type: "agent_settled", aborted: false });
		await harness.flushTasks();

		expect(generateSpy).toHaveBeenCalledTimes(1);
		const call = generateSpy.mock.calls[0]?.[0];
		expect(call?.model.id).toBe("claude-sonnet-4-5");
		expect(call?.maxChars).toBe(120);
		expect(call?.maxOutputTokens).toBe(24_576);
		expect(call?.conversationContext).not.toContain("Older turn to exclude");
		expect(call?.conversationContext).toContain("Tool (bash): all green");
		expect(call?.conversationContext).toContain("Latest reply");
	});

	it("edits and resets the user prompt override via ctx.ui.editor inside the real TUI menu", async () => {
		const agentDir = await makeTempDir("pi-ps-agent-");
		const cwd = await makeTempDir("pi-ps-cwd-");
		const harness = createHarness({ agentDir, cwd, mode: "tui", hasUI: true });
		const tui = createTuiHarness({ width: 90, rows: 24 });
		harness.ctx.ui.custom = tui.custom as typeof harness.ctx.ui.custom;
		const editorSpy = harness.ctx.ui.editor as ReturnType<typeof vi.fn>;
		editorSpy.mockResolvedValueOnce("Custom follow-up prompt instructions.");

		const running = showPromptSuggestionMenu(harness.ctx, {
			agentDir,
			getActiveSuggestion: () => undefined,
			getBranchStats: () => ({ userMessageCount: 2, hasContext: true }),
			getLastModelWarning: () => undefined,
		});

		await tui.waitForOpen();
		tui.send("\x1b[B");
		tui.send("\r");
		await vi.waitFor(() => expect(tui.render().join("\n")).toContain("Edit user prompt"));

		tui.send("\x1b[B");
		tui.send("\r");
		await vi.waitFor(() => expect(editorSpy).toHaveBeenCalledTimes(1));
		await vi.waitFor(async () => {
			expect(await readFile(userPromptPath(agentDir), "utf8")).toBe(
				"Custom follow-up prompt instructions.\n",
			);
		});

		// Cancel a subsequent edit (undefined) leaves the saved override untouched.
		editorSpy.mockResolvedValueOnce(undefined);
		await vi.waitFor(() => expect(tui.render().join("\n")).toContain("Reset user prompt"));
		tui.send("\r");
		await vi.waitFor(() => expect(editorSpy).toHaveBeenCalledTimes(2));
		await vi.waitFor(() => expect(tui.render().join("\n")).toContain("Reset user prompt"));
		expect(await readFile(userPromptPath(agentDir), "utf8")).toBe(
			"Custom follow-up prompt instructions.\n",
		);

		// Reset user prompt removes the file.
		tui.send("\x1b[B");
		tui.send("\x1b[B");
		tui.send("\r");
		await vi.waitFor(() => expect(tui.render().join("\n")).toContain("User: not set"));

		tui.send("\x1b");
		await vi.waitFor(() => expect(tui.render().join("\n")).toContain("Generate now"));
		tui.send("\x1b");
		expect(await running).toBe("closed");
	});
});
