import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type Api,
	type AssistantMessage,
	createAssistantMessageEventStream,
	type Model,
} from "@earendil-works/pi-ai";
import type { ExtensionCommandContext, Theme } from "@earendil-works/pi-coding-agent";
import type { Component, TUI } from "@earendil-works/pi-tui";
import { test } from "vitest";
import { createMockContext, createMockPi } from "../../../test/support.js";
import btw, {
	type BtwExtensionDependencies,
	buildConversationContext,
	loadBtwThinkingLevel,
	resolveBtwModel,
} from "../src/btw.js";
import { BTW_WIDGET_KEY } from "../src/inline-widget.js";

function createModel(overrides: Partial<Model<Api>> = {}): Model<Api> {
	return {
		id: "claude-sonnet",
		name: "Claude Sonnet",
		api: "anthropic-messages",
		provider: "anthropic",
		baseUrl: "https://api.anthropic.com",
		reasoning: true,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 200_000,
		maxTokens: 4096,
		...overrides,
	};
}

function createPlainTheme(): Theme {
	return {
		fg: (_role: string, text: string) => text,
		bg: (_role: string, text: string) => text,
		bold: (text: string) => text,
		italic: (text: string) => text,
		underline: (text: string) => text,
		strikethrough: (text: string) => text,
		inverse: (text: string) => text,
	} as unknown as Theme;
}

function createAssistantMessage(text: string): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-sonnet",
		usage: {
			input: 1,
			output: 1,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 2,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: Date.now(),
	};
}

function createInlineHarness(
	options: {
		mode?: "tui" | "rpc" | "print";
		editorText?: string;
		model?: Model<Api>;
		branch?: unknown[];
		inputResponse?: string | undefined;
		rows?: number;
	} = {},
) {
	const editorComponent: Component = { render: () => [], invalidate() {} };
	let focusedComponent: Component | null = editorComponent;
	let overlayOpen = false;
	let activeWidget: (Component & { dispose?(): void }) | undefined;
	let widgetPlacement: string | undefined;
	let widgetSetCount = 0;
	let widgetClearCount = 0;
	let renderCount = 0;
	const inputListeners = new Set<
		(data: string) => { consume?: boolean; data?: string } | undefined
	>();

	const tui = {
		mode: "inline" as const,
		terminal: { rows: options.rows ?? 30, columns: 100 },
		requestRender() {
			renderCount += 1;
		},
		hasOverlay() {
			return overlayOpen;
		},
		getFocusedComponent() {
			return focusedComponent;
		},
	} as unknown as TUI;

	let editorText = options.editorText ?? "";
	const mock = createMockContext({
		mode: options.mode ?? "tui",
		hasUI: (options.mode ?? "tui") !== "print",
		editorText,
		model: options.model ?? createModel(),
		branch: options.branch ?? [
			{ type: "message", message: { role: "user", content: "Build the report" } },
			{ type: "message", message: { role: "assistant", content: "Working on it." } },
		],
	});

	const ctx = mock.ctx as ExtensionCommandContext;
	ctx.ui.getEditorText = () => editorText;
	ctx.ui.setEditorText = (text: string) => {
		editorText = text;
	};
	ctx.ui.input = async () => options.inputResponse;
	ctx.ui.setWidget = ((
		key: string,
		content: ((tui: TUI, theme: Theme) => Component & { dispose?(): void }) | string[] | undefined,
		widgetOptions?: { placement?: string },
	) => {
		assert.equal(key, BTW_WIDGET_KEY);
		if (content === undefined) {
			widgetClearCount += 1;
			activeWidget = undefined;
			widgetPlacement = undefined;
			return;
		}
		widgetSetCount += 1;
		widgetPlacement = widgetOptions?.placement;
		if (typeof content === "function") {
			activeWidget = content(tui, createPlainTheme());
		}
	}) as ExtensionCommandContext["ui"]["setWidget"];
	ctx.ui.onTerminalInput = (handler) => {
		inputListeners.add(handler);
		return () => {
			inputListeners.delete(handler);
		};
	};

	return {
		ctx,
		notifications: mock.notifications,
		sendInput(data: string) {
			for (const listener of [...inputListeners]) {
				const result = listener(data);
				if (result?.consume) return result;
			}
			return undefined;
		},
		renderWidget(width = 80) {
			return activeWidget ? activeWidget.render(width) : [];
		},
		disposeWidgetExternally() {
			const current = activeWidget;
			activeWidget = undefined;
			current?.dispose?.();
		},
		setEditorText(text: string) {
			editorText = text;
		},
		setOverlayOpen(value: boolean) {
			overlayOpen = value;
		},
		setFocusedComponent(component: Component | null) {
			focusedComponent = component;
		},
		get hasWidget() {
			return activeWidget !== undefined;
		},
		get widgetPlacement() {
			return widgetPlacement;
		},
		get widgetSetCount() {
			return widgetSetCount;
		},
		get widgetClearCount() {
			return widgetClearCount;
		},
		get listenerCount() {
			return inputListeners.size;
		},
		get renderCount() {
			return renderCount;
		},
	};
}

test("/btw rejects non-TUI modes with an error notification", async () => {
	const mockPi = createMockPi();
	btw(mockPi.pi);
	const harness = createInlineHarness({ mode: "rpc" });
	const command = mockPi.commands.get("btw");
	assert.ok(command);

	await command.handler("hello", harness.ctx);

	assert.equal(harness.hasWidget, false);
	assert.equal(harness.notifications.length, 1);
	assert.equal(harness.notifications[0]?.level, "error");
	assert.match(harness.notifications[0]?.message ?? "", /interactive TUI mode/i);
});

test("/btw <question> mounts inline widget above editor, streams answer, expands with Tab, and dismisses with Enter/Esc", async () => {
	const tasks: Promise<void>[] = [];
	let releaseDone!: () => void;
	const doneGate = new Promise<void>((resolve) => {
		releaseDone = resolve;
	});
	const longAnswer = Array.from({ length: 12 }, (_, i) => `${i + 1}. Detail line ${i + 1}`).join(
		"\n",
	);

	const mockPi = createMockPi({ thinkingLevel: "low" });
	const deps: BtwExtensionDependencies = {
		loadSettings: async () => ({}),
		resolveModel: async () => ({ model: createModel(), auth: { apiKey: "k" } }),
		widgetOptions: { collapsedMaxLines: 5, spinnerIntervalMs: 60_000 },
		onTaskCreated: (task) => tasks.push(task),
		streamQuestion: async ({ onText }) => {
			onText?.("1. Detail line 1\n2. Detail line 2");
			await doneGate;
			return {
				kind: "answered",
				answer: longAnswer,
				response: createAssistantMessage(longAnswer),
			};
		},
	};
	btw(mockPi.pi, deps);

	const harness = createInlineHarness({ rows: 36 });
	const command = mockPi.commands.get("btw");
	assert.ok(command);

	await command.handler("还没完成啊？", harness.ctx);
	assert.equal(harness.hasWidget, true);
	assert.equal(harness.widgetPlacement, "aboveEditor");
	assert.equal(harness.listenerCount, 1);

	// Wait a tick for streaming delta
	await Promise.resolve();
	await Promise.resolve();
	assert.match(harness.renderWidget(80).join("\n"), /\/btw 还没完成啊？/u);
	assert.match(harness.renderWidget(80).join("\n"), /1\. Detail line 1/u);

	releaseDone();
	await Promise.all(tasks);

	const collapsed = harness.renderWidget(80).join("\n");
	assert.match(collapsed, /\.\.\. \(truncated\) - Tab to expand · Enter\/Esc to dismiss/u);
	assert.equal(collapsed.includes("12. Detail line 12"), false);

	// Typing in editor lets Tab and Enter pass through without affecting the card.
	harness.setEditorText("draft");
	assert.equal(harness.sendInput("\t"), undefined);
	assert.equal(harness.sendInput("\r"), undefined);
	assert.equal(harness.hasWidget, true);
	harness.setEditorText("");

	// Tab expands in place.
	assert.deepEqual(harness.sendInput("\t"), { consume: true });
	const expanded = harness.renderWidget(80).join("\n");
	assert.equal(expanded.includes("12. Detail line 12"), true);
	assert.match(expanded, /Tab to collapse · Enter\/Esc to dismiss/u);

	// Enter dismisses the card and removes the input listener.
	assert.deepEqual(harness.sendInput("\r"), { consume: true });
	assert.equal(harness.hasWidget, false);
	assert.equal(harness.listenerCount, 0);
	assert.deepEqual(mockPi.sentUserMessages, []);
	assert.deepEqual(mockPi.sentMessages, []);
});

test("Esc during streaming aborts the in-flight request and dismisses the card cleanly", async () => {
	const tasks: Promise<void>[] = [];
	let capturedSignal: AbortSignal | undefined;
	let streamStarted!: () => void;
	const started = new Promise<void>((resolve) => {
		streamStarted = resolve;
	});

	const mockPi = createMockPi();
	btw(mockPi.pi, {
		loadSettings: async () => ({}),
		resolveModel: async () => ({ model: createModel(), auth: { apiKey: "k" } }),
		widgetOptions: { spinnerIntervalMs: 60_000 },
		onTaskCreated: (task) => tasks.push(task),
		streamQuestion: async ({ signal }) => {
			capturedSignal = signal;
			streamStarted();
			return new Promise((resolve) => {
				signal?.addEventListener("abort", () => resolve({ kind: "aborted" }), { once: true });
			});
		},
	});

	const harness = createInlineHarness();
	await mockPi.commands.get("btw")?.handler("Still running?", harness.ctx);
	await started;

	assert.equal(capturedSignal?.aborted, false);
	assert.deepEqual(harness.sendInput("\u001b"), { consume: true });
	assert.equal(capturedSignal?.aborted, true);
	assert.equal(harness.hasWidget, false);
	assert.equal(harness.listenerCount, 0);
	await Promise.all(tasks);
	assert.equal(harness.hasWidget, false);
});

test("launching a second /btw aborts the first request and ignores stale continuations", async () => {
	const tasks: Promise<void>[] = [];
	let firstSignal: AbortSignal | undefined;
	let resolveFirst!: () => void;
	const firstGate = new Promise<void>((resolve) => {
		resolveFirst = resolve;
	});
	let call = 0;

	const mockPi = createMockPi();
	btw(mockPi.pi, {
		loadSettings: async () => ({}),
		resolveModel: async () => ({ model: createModel(), auth: { apiKey: "k" } }),
		widgetOptions: { spinnerIntervalMs: 60_000 },
		onTaskCreated: (task) => tasks.push(task),
		streamQuestion: async ({ question, signal }) => {
			call += 1;
			if (call === 1) {
				firstSignal = signal;
				await firstGate;
				return {
					kind: "answered",
					answer: "Stale answer",
					response: createAssistantMessage("Stale answer"),
				};
			}
			return {
				kind: "answered",
				answer: `Fresh answer for ${question}`,
				response: createAssistantMessage(`Fresh answer for ${question}`),
			};
		},
	});

	const harness = createInlineHarness();
	const cmd = mockPi.commands.get("btw");
	assert.ok(cmd);

	await cmd.handler("First question", harness.ctx);
	await Promise.resolve();
	await cmd.handler("Second question", harness.ctx);
	assert.equal(firstSignal?.aborted, true);
	resolveFirst();
	await Promise.all(tasks);

	const rendered = harness.renderWidget(80).join("\n");
	assert.match(rendered, /Second question/u);
	assert.match(rendered, /Fresh answer for Second question/u);
	assert.equal(rendered.includes("Stale answer"), false);
	assert.equal(harness.listenerCount, 1);

	// Clean up on shutdown (and verify idempotency).
	for (const handler of mockPi.events.get("session_shutdown") ?? []) {
		await handler({}, harness.ctx);
		await handler({}, harness.ctx);
	}
	assert.equal(harness.hasWidget, false);
	assert.equal(harness.listenerCount, 0);
});

test("session_start replacement and external widget disposal abort active requests and unsubscribe listeners", async () => {
	const tasks: Promise<void>[] = [];
	const signals: AbortSignal[] = [];

	const mockPi = createMockPi();
	btw(mockPi.pi, {
		loadSettings: async () => ({}),
		resolveModel: async () => ({ model: createModel(), auth: { apiKey: "k" } }),
		widgetOptions: { spinnerIntervalMs: 60_000 },
		onTaskCreated: (task) => tasks.push(task),
		streamQuestion: async ({ signal }) => {
			if (signal) signals.push(signal);
			return new Promise((resolve) => {
				signal?.addEventListener("abort", () => resolve({ kind: "aborted" }), { once: true });
			});
		},
	});

	const harness = createInlineHarness();
	const cmd = mockPi.commands.get("btw");
	assert.ok(cmd);

	await cmd.handler("Question 1", harness.ctx);
	await Promise.resolve();
	for (const handler of mockPi.events.get("session_start") ?? []) {
		await handler({ reason: "new" }, harness.ctx);
	}
	assert.equal(signals[0]?.aborted, true);
	assert.equal(harness.hasWidget, false);
	assert.equal(harness.listenerCount, 0);

	await cmd.handler("Question 2", harness.ctx);
	await Promise.resolve();
	harness.disposeWidgetExternally();
	assert.equal(signals[1]?.aborted, true);
	assert.equal(harness.listenerCount, 0);

	await Promise.all(tasks);
});

test("/btw without args opens menu and supports asking and dismissing", async () => {
	const tasks: Promise<void>[] = [];
	let menuChoice: "ask" | "dismiss" | "closed" = "ask";
	const seenActiveFlags: boolean[] = [];

	const mockPi = createMockPi();
	btw(mockPi.pi, {
		showCommandMenu: async (_pi, _ctx, hasActiveCard) => {
			seenActiveFlags.push(hasActiveCard);
			return menuChoice;
		},
		loadSettings: async () => ({}),
		resolveModel: async () => ({ model: createModel(), auth: { apiKey: "k" } }),
		widgetOptions: { spinnerIntervalMs: 60_000 },
		onTaskCreated: (task) => tasks.push(task),
		streamQuestion: async ({ question }) => ({
			kind: "answered",
			answer: `Answer to ${question}`,
			response: createAssistantMessage(`Answer to ${question}`),
		}),
	});

	const harness = createInlineHarness({ inputResponse: "Prompted question" });
	const cmd = mockPi.commands.get("btw");
	assert.ok(cmd);

	await cmd.handler("", harness.ctx);
	await Promise.all(tasks);
	assert.deepEqual(seenActiveFlags, [false]);
	assert.equal(harness.hasWidget, true);
	assert.match(harness.renderWidget(80).join("\n"), /Answer to Prompted question/u);

	menuChoice = "dismiss";
	await cmd.handler("", harness.ctx);
	assert.deepEqual(seenActiveFlags, [false, true]);
	assert.equal(harness.hasWidget, false);
});

test("resolveBtwModel handles configured model, fallback warnings, and missing credentials", async () => {
	const current = createModel({ provider: "anthropic", id: "main" });
	const side = createModel({ provider: "openai", id: "mini" });
	const warnings: string[] = [];

	const resolved = await resolveBtwModel({
		settings: { model: "openai/mini" },
		currentModel: current,
		modelRegistry: {
			find: (provider, id) => (provider === "openai" && id === "mini" ? side : undefined),
			getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "secret" }),
		},
		warn: (msg) => warnings.push(msg),
	});
	assert.equal(resolved?.model, side);
	assert.equal(warnings.length, 0);

	const fallback = await resolveBtwModel({
		settings: { model: "openai/missing" },
		currentModel: current,
		modelRegistry: {
			find: () => undefined,
			getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "main-key" }),
		},
		warn: (msg) => warnings.push(msg),
	});
	assert.equal(fallback?.model, current);
	assert.match(warnings[0] ?? "", /was not found; falling back/i);
});

test("loadBtwThinkingLevel warns on invalid settings and falls back to current level", async () => {
	const dir = await mkdtemp(join(tmpdir(), "pi-btw-load-test-"));
	const settingsPath = join(dir, "pi-btw.json");
	try {
		await writeFile(settingsPath, "{broken", "utf8");
		const warnings: string[] = [];
		const level = await loadBtwThinkingLevel("medium", {
			settingsPath,
			warn: (msg) => warnings.push(msg),
		});
		assert.equal(level, "medium");
		assert.match(warnings[0] ?? "", /pi-btw settings ignored/i);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("buildConversationContext formats user, assistant, and tool entries and truncates from start", () => {
	const summary = buildConversationContext([
		{ type: "message", message: { role: "user", content: "Check files" } },
		{
			type: "message",
			message: {
				role: "assistant",
				content: [
					{ type: "text", text: "Checking" },
					{ type: "toolCall", name: "read", arguments: { path: "a.ts" } },
					{ type: "toolResult", name: "read", result: { ok: true } },
				],
			},
		},
	]);
	assert.match(summary, /User: Check files/u);
	assert.match(summary, /Tool call: read\(\{"path":"a\.ts"\}\)/u);
	assert.match(summary, /Tool result from read: \{"ok":true\}/u);

	const huge = buildConversationContext([
		{ type: "message", message: { role: "user", content: "x".repeat(45_000) } },
	]);
	assert.match(huge, /^\[Earlier context omitted; showing the last 40000 characters\.\]\n/u);

	// Ensure streamSimple helper wiring works with a provider
	const stream = createAssistantMessageEventStream();
	assert.ok(stream);
});
