import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Api, Context, Model } from "@earendil-works/pi-ai";
import type { ExtensionCommandContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { test, vi } from "vitest";
import { createMockContext, createMockPi } from "../../../test/support.js";
import autoTitle from "../src/auto-title.js";
import type { ModelCompleter } from "../src/generator.js";
import { DEFAULT_AUTO_TITLE_SETTINGS, projectSettingsFilePath } from "../src/settings.js";

function emit(
	mock: ReturnType<typeof createMockPi>,
	eventName: string,
	eventData: unknown,
	ctx: unknown,
) {
	const handlers = mock.events.get(eventName) ?? [];
	return Promise.all(handlers.map((handler) => handler(eventData, ctx)));
}

test("auto-title triggers on turn 2 agent_settled and sets session name silently", async () => {
	const mock = createMockPi();
	autoTitle(mock.pi);

	const entries: SessionEntry[] = [];

	let completeCalledWith: { model: Model<Api>; context: unknown } | null = null;
	const mockModel = {
		provider: "anthropic",
		id: "claude-3-5-haiku-20241022",
	} as unknown as Model<Api>;

	const mockRegistry = {
		find() {
			return mockModel;
		},
		hasConfiguredAuth() {
			return true;
		},
		getAvailable() {
			return [mockModel];
		},
		async complete(model: Model<Api>, context: Context) {
			assert.equal(context.systemPrompt, "Background title rules");
			completeCalledWith = { model, context };
			return {
				role: "assistant",
				content: [{ type: "text", text: "Database Pool Refactor" }],
			};
		},
	};

	const mockContext = createMockContext({
		model: mockModel,
		isProjectTrusted: () => true,
		sessionManager: {
			getSessionId: () => "sess-1",
			getSessionName: () => mock.rawPi.getSessionName(),
			getBranch: () => entries,
			getEntries: () => entries,
		} as unknown as ExtensionCommandContext["sessionManager"],
		modelRegistry: mockRegistry as unknown as ExtensionCommandContext["modelRegistry"],
	});

	mkdirSync(join((mockContext.ctx as ExtensionCommandContext).cwd, ".pi", "system-prompts"), {
		recursive: true,
	});
	writeFileSync(
		join(
			(mockContext.ctx as ExtensionCommandContext).cwd,
			".pi",
			"system-prompts",
			"auto-title.md",
		),
		"Background title rules",
	);

	// 1. Session start with empty entries
	emit(mock, "session_start", { type: "session_start", reason: "new" }, mockContext.ctx);
	assert.equal(mock.rawPi.getSessionName(), undefined);

	// 2. Turn 1
	emit(mock, "agent_start", { type: "agent_start" }, mockContext.ctx);
	entries.push(
		{
			type: "message",
			id: "m1",
			parentId: null,
			timestamp: "2026-10-01T00:00:01Z",
			message: { role: "user", content: "I want to refactor the database module." },
		} as unknown as SessionEntry,
		{
			type: "message",
			id: "m2",
			parentId: "m1",
			timestamp: "2026-10-01T00:00:02Z",
			message: { role: "assistant", content: "Sure, what changes do you need?" },
		} as unknown as SessionEntry,
	);
	emit(mock, "agent_settled", { type: "agent_settled" }, mockContext.ctx);
	await Promise.resolve();
	assert.equal(mock.rawPi.getSessionName(), undefined);
	assert.equal(completeCalledWith, null);

	// 3. Turn 2
	emit(mock, "agent_start", { type: "agent_start" }, mockContext.ctx);
	entries.push(
		{
			type: "message",
			id: "m3",
			parentId: "m2",
			timestamp: "2026-10-01T00:00:03Z",
			message: { role: "user", content: "Let's add connection pooling and timeout handling." },
		} as unknown as SessionEntry,
		{
			type: "message",
			id: "m4",
			parentId: "m3",
			timestamp: "2026-10-01T00:00:04Z",
			message: { role: "assistant", content: "I will add the pool configuration." },
		} as unknown as SessionEntry,
	);
	emit(mock, "agent_settled", { type: "agent_settled" }, mockContext.ctx);

	// Wait for background Promise in agent_settled
	await new Promise((resolve) => setTimeout(resolve, 50));

	assert.ok(completeCalledWith);
	assert.equal(mock.rawPi.getSessionName(), "Database Pool Refactor");
	// Silent: no notification toast shown during background auto-titling
	assert.equal(mockContext.notifications.length, 0);

	// 4. Turn 3 should NOT trigger again
	completeCalledWith = null;
	emit(mock, "agent_start", { type: "agent_start" }, mockContext.ctx);
	emit(mock, "agent_settled", { type: "agent_settled" }, mockContext.ctx);
	await new Promise((resolve) => setTimeout(resolve, 50));
	assert.equal(completeCalledWith, null);
});

test("auto-title counts real user turns, not agent runs", async () => {
	const mock = createMockPi();
	autoTitle(mock.pi);

	const entries: SessionEntry[] = [
		{
			type: "message",
			id: "m1",
			parentId: null,
			timestamp: "2026-10-01T00:00:01Z",
			message: { role: "user", content: "Implement gray rollout" },
		} as unknown as SessionEntry,
		{
			type: "message",
			id: "m2",
			parentId: "m1",
			timestamp: "2026-10-01T00:00:02Z",
			message: { role: "assistant", content: "Working on it." },
		} as unknown as SessionEntry,
	];

	let completeCalled = false;
	const mockModel = { provider: "anthropic", id: "haiku" } as unknown as Model<Api>;
	const mockRegistry = {
		find: () => mockModel,
		hasConfiguredAuth: () => true,
		getAvailable: () => [mockModel],
		complete: async () => {
			completeCalled = true;
			return { role: "assistant", content: [{ type: "text", text: "Gray Rollout" }] };
		},
	};

	const mockContext = createMockContext({
		model: mockModel,
		sessionManager: {
			getSessionId: () => "sess-overshoot",
			getSessionName: () => mock.rawPi.getSessionName(),
			getBranch: () => entries,
			getEntries: () => entries,
		} as unknown as ExtensionCommandContext["sessionManager"],
		modelRegistry: mockRegistry as unknown as ExtensionCommandContext["modelRegistry"],
	});

	emit(mock, "session_start", { type: "session_start", reason: "new" }, mockContext.ctx);

	// Injected turns (e.g. subagent completions) start agent runs but are not
	// user turns; several of them must not satisfy or overshoot the trigger.
	emit(mock, "agent_start", { type: "agent_start" }, mockContext.ctx);
	emit(mock, "agent_settled", { type: "agent_settled" }, mockContext.ctx);
	emit(mock, "agent_start", { type: "agent_start" }, mockContext.ctx);
	emit(mock, "agent_start", { type: "agent_start" }, mockContext.ctx);
	emit(mock, "agent_settled", { type: "agent_settled" }, mockContext.ctx);
	await new Promise((resolve) => setTimeout(resolve, 50));
	assert.equal(completeCalled, false);

	// The second real user turn triggers titling at its settle.
	entries.push(
		{
			type: "message",
			id: "m3",
			parentId: "m2",
			timestamp: "2026-10-01T00:00:03Z",
			message: { role: "user", content: "Also verify the contract" },
		} as unknown as SessionEntry,
		{
			type: "message",
			id: "m4",
			parentId: "m3",
			timestamp: "2026-10-01T00:00:04Z",
			message: { role: "assistant", content: "Done." },
		} as unknown as SessionEntry,
	);
	emit(mock, "agent_start", { type: "agent_start" }, mockContext.ctx);
	emit(mock, "agent_settled", { type: "agent_settled" }, mockContext.ctx);

	await new Promise((resolve) => setTimeout(resolve, 50));

	assert.equal(completeCalled, true);
	assert.equal(mock.rawPi.getSessionName(), "Gray Rollout");
});

test("auto-title does not overwrite an existing session name", async () => {
	const mock = createMockPi();
	mock.rawPi.setSessionName("Manual User Name");
	autoTitle(mock.pi);

	let completeCalled = false;
	const mockRegistry = {
		find: () => ({ provider: "anthropic", id: "claude-haiku" }) as unknown as Model<Api>,
		hasConfiguredAuth: () => true,
		getAvailable: () => [],
		complete: async () => {
			completeCalled = true;
			return { role: "assistant", content: [{ type: "text", text: "New Name" }] };
		},
	};

	const mockContext = createMockContext({
		sessionManager: {
			getSessionId: () => "sess-2",
			getSessionName: () => "Manual User Name",
			getBranch: () => [],
			getEntries: () => [],
		} as unknown as ExtensionCommandContext["sessionManager"],
		modelRegistry: mockRegistry as unknown as ExtensionCommandContext["modelRegistry"],
	});

	emit(mock, "session_start", { type: "session_start", reason: "resume" }, mockContext.ctx);
	emit(mock, "agent_start", { type: "agent_start" }, mockContext.ctx);
	emit(mock, "agent_settled", { type: "agent_settled" }, mockContext.ctx);
	emit(mock, "agent_start", { type: "agent_start" }, mockContext.ctx);
	emit(mock, "agent_settled", { type: "agent_settled" }, mockContext.ctx);

	await new Promise((resolve) => setTimeout(resolve, 50));

	assert.equal(completeCalled, false);
	assert.equal(mock.rawPi.getSessionName(), "Manual User Name");
});

const commandModes = ["tui", "rpc", "print", "json"] as const;
type CommandMode = (typeof commandModes)[number];

function createCommandFixture(
	options: {
		mode?: CommandMode;
		name?: string | null;
		noModel?: boolean;
		noContext?: boolean;
		enabled?: boolean;
		complete?: ModelCompleter["complete"];
	} = {},
) {
	const mock = createMockPi();
	if (options.name !== null) mock.rawPi.setSessionName(options.name ?? "Manual User Name");
	const setName = vi.spyOn(mock.rawPi, "setSessionName");
	autoTitle(mock.pi);

	const entries: SessionEntry[] = options.noContext
		? []
		: [
				{
					type: "message",
					id: "m1",
					parentId: null,
					timestamp: "2026-10-01T00:00:01Z",
					message: { role: "user", content: "Optimize web performance" },
				} as unknown as SessionEntry,
			];
	const model = { provider: "anthropic", id: "haiku" } as unknown as Model<Api>;
	const complete = vi.fn<ModelCompleter["complete"]>(
		options.complete ??
			(async () => ({
				role: "assistant",
				content: [{ type: "text", text: "Web Perf Optimization" }],
			})),
	);
	const mockContext = createMockContext({
		mode: options.mode ?? "tui",
		isProjectTrusted: () => true,
		model: options.noModel ? undefined : model,
		sessionManager: {
			getSessionId: () => "sess-3",
			getSessionName: () => mock.rawPi.getSessionName(),
			getBranch: () => entries,
			getEntries: () => entries,
		},
		modelRegistry: {
			find: () => (options.noModel ? undefined : model),
			hasConfiguredAuth: () => !options.noModel,
			getAvailable: () => (options.noModel ? [] : [model]),
			complete,
		},
	});
	const ctx = mockContext.ctx as unknown as ExtensionCommandContext;
	mkdirSync(join(ctx.cwd, ".pi", "system-prompts"), { recursive: true });
	writeFileSync(join(ctx.cwd, ".pi", "system-prompts", "auto-title.md"), "Manual title rules");
	writeFileSync(
		projectSettingsFilePath(ctx.cwd),
		JSON.stringify({ ...DEFAULT_AUTO_TITLE_SETTINGS, enabled: options.enabled ?? true }),
	);
	const command = mock.commands.get("auto-title");
	assert.ok(command);
	emit(mock, "session_start", { type: "session_start", reason: "resume" }, ctx);

	return {
		mock,
		ctx,
		entries,
		complete,
		setName,
		command,
		notifications: mockContext.notifications,
		run: (args: string) => Promise.resolve(command.handler(args, ctx)),
		emit: (event: string) => emit(mock, event, { type: event }, ctx),
	};
}

function deferred<T>() {
	let resolve!: (value: T) => void;
	let reject!: (reason: unknown) => void;
	const promise = new Promise<T>((resolvePromise, rejectPromise) => {
		resolve = resolvePromise;
		reject = rejectPromise;
	});
	return { promise, resolve, reject };
}

function pendingCompletion() {
	const started = deferred<AbortSignal | undefined>();
	const response = deferred<Awaited<ReturnType<ModelCompleter["complete"]>>>();
	const complete: ModelCompleter["complete"] = async (_model, _context, options) => {
		started.resolve(options?.signal);
		return response.promise;
	};
	return {
		started: started.promise,
		complete,
		resolve: () =>
			response.resolve({
				role: "assistant",
				content: [{ type: "text", text: "Web Perf Optimization" }],
			}),
		reject: () => response.reject(new Error("Model failed")),
	};
}

test.each(["", " ", " \t\n "])("/auto-title %j regenerates an existing title", async (args) => {
	const fixture = createCommandFixture();
	await fixture.run(args);

	assert.equal(fixture.mock.sessionName, "Web Perf Optimization");
	assert.equal(fixture.setName.mock.calls.length, 1);
	assert.equal(fixture.complete.mock.calls.length, 1);
	assert.equal(fixture.complete.mock.calls[0][1].systemPrompt, "Manual title rules");
	assert.deepEqual(fixture.notifications, [
		{ message: 'Session title set to: "Web Perf Optimization"', level: "info" },
	]);
	const signal = fixture.complete.mock.calls[0][2]?.signal;
	assert.ok(signal);
	await fixture.emit("session_shutdown");
	assert.equal(signal.aborted, false, "completed request reference must be released");
});

test.each(
	(["tui", "rpc"] as const).flatMap((mode) =>
		[null, "Manual User Name"].map((name) => ({ mode, name })),
	),
)("/auto-title status is read-only in $mode with title $name", async ({ mode, name }) => {
	const fixture = createCommandFixture({ mode, name });
	await fixture.run("  status  ");

	assert.deepEqual(fixture.notifications, [
		{
			message: [
				"Auto-Title Status:",
				`  • Current title: ${name ?? "(none)"}`,
				"  • Configured model: haiku",
				"  • Trigger turn: 2 (Current user turns: 1)",
				"  • Refresh interval: 5 turns",
				"  • Enabled: true",
				"",
				"Usage:",
				"  /auto-title             - Generate a title now",
				"  /auto-title status      - Show status",
				"  /auto-title set <name>  - Set session title",
			].join("\n"),
			level: "info",
		},
	]);
	assert.equal(fixture.mock.sessionName, name ?? undefined);
	assert.equal(fixture.complete.mock.calls.length, 0);
	assert.equal(fixture.setName.mock.calls.length, 0);

	// An unnamed session must still be eligible for automatic titling.
	fixture.entries.push({
		type: "message",
		message: { role: "user", content: "Also verify the contract" },
	} as unknown as SessionEntry);
	await fixture.emit("agent_settled");
	assert.equal(fixture.complete.mock.calls.length, name === null ? 1 : 0);
});

const invalidArguments = [
	"generate",
	"now",
	"unknown",
	"status extra",
	"status\textra",
	"set",
	"set   ",
	"set\t",
];

test.each(commandModes.flatMap((mode) => invalidArguments.map((args) => ({ mode, args }))))(
	"/auto-title rejects $args in $mode",
	async ({ mode, args }) => {
		const fixture = createCommandFixture({ mode });
		if (fixture.ctx.hasUI) {
			await fixture.run(args);
			assert.equal(fixture.notifications.length, 1);
			assert.deepEqual(fixture.notifications[0], {
				message: "Usage: /auto-title | /auto-title status | /auto-title set <name>",
				level: "error",
			});
		} else {
			await assert.rejects(fixture.run(args), /Usage: \/auto-title/);
			assert.deepEqual(fixture.notifications, []);
		}
		assert.equal(fixture.mock.sessionName, "Manual User Name");
		assert.equal(fixture.complete.mock.calls.length, 0);
		assert.equal(fixture.setName.mock.calls.length, 0);
	},
);

test.each(["print", "json"] as const)("/auto-title status rejects %s mode", async (mode) => {
	const fixture = createCommandFixture({ mode });
	await assert.rejects(fixture.run("status"), /Status is only available in TUI and RPC modes/);
	assert.equal(fixture.complete.mock.calls.length, 0);
	assert.equal(fixture.setName.mock.calls.length, 0);
	assert.deepEqual(fixture.notifications, []);
});

test.each(commandModes)("/auto-title generation and set work in %s mode", async (mode) => {
	const fixture = createCommandFixture({ mode });
	await fixture.run("");
	assert.equal(fixture.mock.sessionName, "Web Perf Optimization");

	await fixture.run("  set   Manual User Name  ");
	assert.equal(fixture.mock.sessionName, "Manual User Name");
	assert.equal(fixture.complete.mock.calls.length, 1);
	assert.equal(fixture.setName.mock.calls.length, 2);
	assert.deepEqual(
		fixture.notifications,
		fixture.ctx.hasUI
			? [
					{ message: 'Session title set to: "Web Perf Optimization"', level: "info" },
					{ message: 'Session title set to: "Manual User Name"', level: "info" },
				]
			: [],
	);
});

const generationFailures = [
	{
		scenario: "no usable model",
		options: { noModel: true },
		message: 'auto-title: Could not resolve a usable model for "haiku".',
		level: "error",
		calls: 0,
	},
	{
		scenario: "no context",
		options: { noContext: true },
		message: "auto-title: No conversation context found to generate title.",
		level: "warning",
		calls: 0,
	},
	{
		scenario: "empty response",
		options: { complete: async () => ({ content: [] }) },
		message: "auto-title: Failed to generate title from model.",
		level: "error",
		calls: 1,
	},
	{
		scenario: "model exception",
		options: {
			complete: async () => {
				throw new Error("Model failed");
			},
		},
		message: "auto-title: Failed to generate title from model.",
		level: "error",
		calls: 1,
	},
];

test.each(
	(["tui", "rpc"] as const).flatMap((mode) =>
		generationFailures.map((failure) => ({ ...failure, mode })),
	),
)("/auto-title preserves the title on $scenario in $mode", async (failure) => {
	const fixture = createCommandFixture({ ...failure.options, mode: failure.mode });
	await fixture.run("");
	assert.equal(fixture.mock.sessionName, "Manual User Name");
	assert.equal(fixture.setName.mock.calls.length, 0);
	assert.equal(fixture.complete.mock.calls.length, failure.calls);
	assert.deepEqual(fixture.notifications, [{ message: failure.message, level: failure.level }]);
	const signal = fixture.complete.mock.calls[0]?.[2]?.signal;
	await fixture.emit("session_shutdown");
	if (signal) assert.equal(signal.aborted, false);
});

test("disabled automatic naming still permits explicit generation", async () => {
	const fixture = createCommandFixture({ enabled: false, name: null });
	fixture.entries.push({
		type: "message",
		message: { role: "user", content: "Also verify the contract" },
	} as unknown as SessionEntry);
	await fixture.emit("agent_settled");
	assert.equal(fixture.complete.mock.calls.length, 0);
	assert.equal(fixture.mock.sessionName, undefined);
	assert.deepEqual(fixture.notifications, []);

	await fixture.run("");
	assert.equal(fixture.complete.mock.calls.length, 1);
	assert.equal(fixture.mock.sessionName, "Web Perf Optimization");
});

test.each(
	(["session_start", "session_shutdown", "set"] as const).flatMap((action) =>
		(["resolve", "reject"] as const).map((outcome) => ({ action, outcome })),
	),
)(
	"in-flight generation is cancelled by $action before late $outcome",
	async ({ action, outcome }) => {
		const pending = pendingCompletion();
		const fixture = createCommandFixture({ complete: pending.complete });
		const running = fixture.run("");
		const signal = await pending.started;
		assert.ok(signal);
		assert.equal(signal.aborted, false);

		if (action === "set") {
			await fixture.run("set Manual User Name");
		} else {
			await fixture.emit(action);
		}
		assert.equal(signal.aborted, true);
		const notifications = [...fixture.notifications];
		pending[outcome]();
		await running;
		assert.equal(fixture.mock.sessionName, "Manual User Name");
		assert.equal(fixture.setName.mock.calls.length, action === "set" ? 1 : 0);
		assert.deepEqual(fixture.notifications, notifications);
	},
);

test("status and invalid arguments do not cancel in-flight generation", async () => {
	const pending = pendingCompletion();
	const fixture = createCommandFixture({ complete: pending.complete });
	const running = fixture.run("");
	const signal = await pending.started;
	assert.ok(signal);
	await fixture.run("status");
	await fixture.run("generate");
	assert.equal(signal.aborted, false);
	assert.equal(fixture.setName.mock.calls.length, 0);
	pending.resolve();
	await running;
	assert.equal(fixture.mock.sessionName, "Web Perf Optimization");
});

test.each(["shutdown", "complete", "new-first"] as const)(
	"concurrent generation retains request ownership: %s",
	async (order) => {
		const pending = [pendingCompletion(), pendingCompletion()];
		let index = 0;
		const fixture = createCommandFixture({
			complete: (...args) => pending[index++].complete(...args),
		});
		const first = fixture.run("");
		const firstSignal = await pending[0].started;
		const second = fixture.run("");
		const secondSignal = await pending[1].started;
		assert.ok(firstSignal);
		assert.ok(secondSignal);
		assert.equal(firstSignal.aborted, true);
		assert.equal(secondSignal.aborted, false);

		if (order === "new-first") {
			pending[1].resolve();
			await second;
		}
		pending[0].resolve();
		await first;
		assert.equal(secondSignal.aborted, false);

		if (order === "shutdown") {
			await fixture.emit("session_shutdown");
			assert.equal(secondSignal.aborted, true, "old finally must not clear the new controller");
		}
		if (order !== "new-first") {
			pending[1].resolve();
			await second;
		}
		assert.equal(fixture.setName.mock.calls.length, order === "shutdown" ? 0 : 1);
		assert.equal(fixture.notifications.length, order === "shutdown" ? 0 : 1);
		assert.equal(
			fixture.mock.sessionName,
			order === "shutdown" ? "Manual User Name" : "Web Perf Optimization",
		);
	},
);

test.each([
	{ prefix: "", values: ["status", "set"] },
	{ prefix: "s", values: ["status", "set"] },
	{ prefix: "st", values: ["status"] },
	{ prefix: "se", values: ["set"] },
	{ prefix: "status", values: ["status"] },
	{ prefix: "set", values: ["set"] },
	...["generate", "now", "unknown", "status ", "status extra", "set ", "set Manual"].map(
		(prefix) => ({ prefix, values: [] }),
	),
])("argument completions filter %j without completing titles", async ({ prefix, values }) => {
	const fixture = createCommandFixture();
	assert.ok(fixture.command.getArgumentCompletions);
	assert.deepEqual(
		await fixture.command.getArgumentCompletions(prefix),
		values.length > 0 ? values.map((value) => ({ value, label: value })) : null,
	);
	assert.equal(fixture.complete.mock.calls.length, 0);
	assert.equal(fixture.setName.mock.calls.length, 0);
});

function userTurnEntries(turn: number): SessionEntry[] {
	return [
		{
			type: "message",
			id: `u${turn}`,
			parentId: null,
			timestamp: "2026-10-01T00:00:00Z",
			message: { role: "user", content: `User prompt ${turn}` },
		} as unknown as SessionEntry,
		{
			type: "message",
			id: `a${turn}`,
			parentId: `u${turn}`,
			timestamp: "2026-10-01T00:00:01Z",
			message: { role: "assistant", content: `Assistant reply ${turn}` },
		} as unknown as SessionEntry,
	];
}

function createRefreshFixture(
	options: {
		settings?: Record<string, unknown>;
		initialName?: string;
		initialEntries?: SessionEntry[];
		emitOnSetName?: "sync" | "async" | "none";
		complete?: ModelCompleter["complete"];
	} = {},
) {
	const mock = createMockPi();
	const entries: SessionEntry[] = [...(options.initialEntries ?? [])];
	const generatedTitles: string[] = [];
	const emitMode = options.emitOnSetName ?? "sync";

	const rawSetSessionName = mock.rawPi.setSessionName.bind(mock.rawPi);
	mock.rawPi.setSessionName = (name: string) => {
		rawSetSessionName(name);
		entries.push({
			type: "session_info",
			id: `info-${entries.length}`,
			parentId: null,
			timestamp: "2026-10-01T00:00:00Z",
			name,
		} as unknown as SessionEntry);
		if (emitMode === "sync") {
			void emit(
				mock,
				"session_info_changed",
				{ type: "session_info_changed", name: mock.rawPi.getSessionName() },
				mockContext.ctx,
			);
		} else if (emitMode === "async") {
			const emittedName = mock.rawPi.getSessionName();
			queueMicrotask(() => {
				void emit(
					mock,
					"session_info_changed",
					{ type: "session_info_changed", name: emittedName },
					mockContext.ctx,
				);
			});
		}
	};

	const rawAppendEntry = mock.rawPi.appendEntry.bind(mock.rawPi);
	mock.rawPi.appendEntry = (customType: string, data: unknown) => {
		rawAppendEntry(customType, data);
		entries.push({
			type: "custom",
			id: `custom-${entries.length}`,
			parentId: null,
			timestamp: "2026-10-01T00:00:00Z",
			customType,
			data,
		} as unknown as SessionEntry);
	};

	if (options.initialName) {
		rawSetSessionName(options.initialName);
	}

	autoTitle(mock.pi);

	let callCount = 0;
	const model = { provider: "anthropic", id: "haiku" } as unknown as Model<Api>;
	const complete = vi.fn<ModelCompleter["complete"]>(
		options.complete ??
			(async () => {
				callCount += 1;
				const title = `Title ${callCount}`;
				generatedTitles.push(title);
				return { role: "assistant", content: [{ type: "text", text: title }] };
			}),
	);

	const mockContext = createMockContext({
		model,
		isProjectTrusted: () => true,
		sessionManager: {
			getSessionId: () => "sess-refresh",
			getSessionName: () => mock.rawPi.getSessionName(),
			getBranch: () => entries,
			getEntries: () => entries,
		} as unknown as ExtensionCommandContext["sessionManager"],
		modelRegistry: {
			find: () => model,
			hasConfiguredAuth: () => true,
			getAvailable: () => [model],
			complete,
		} as unknown as ExtensionCommandContext["modelRegistry"],
	});

	if (options.settings) {
		mkdirSync(join((mockContext.ctx as ExtensionCommandContext).cwd, ".pi"), {
			recursive: true,
		});
		writeFileSync(
			projectSettingsFilePath((mockContext.ctx as ExtensionCommandContext).cwd),
			JSON.stringify(options.settings),
		);
	}

	return {
		mock,
		ctx: mockContext.ctx as unknown as ExtensionCommandContext,
		entries,
		complete,
		generatedTitles,
		emit: (eventName: string, data: unknown = { type: eventName }) =>
			emit(mock, eventName, data, mockContext.ctx),
		runCommand: (args: string) => {
			const command = mock.commands.get("auto-title");
			assert.ok(command);
			return Promise.resolve(command.handler(args, mockContext.ctx));
		},
		addTurn: (turn: number) => entries.push(...userTurnEntries(turn)),
	};
}

test("auto-title recalibrates at default multiples of 5 without duplicating injected settles", async () => {
	const fixture = createRefreshFixture({ emitOnSetName: "async" });
	await fixture.emit("session_start", { type: "session_start", reason: "new" });

	const expectedCallsAtTurn = new Map<number, number>([
		[1, 0],
		[2, 1],
		[3, 1],
		[4, 1],
		[5, 2],
		[6, 2],
		[7, 2],
		[8, 2],
		[9, 2],
		[10, 3],
		[11, 3],
		[14, 3],
		[15, 4],
	]);

	for (let turn = 1; turn <= 15; turn += 1) {
		fixture.addTurn(turn);
		await fixture.emit("agent_settled");
		// Drain async microtask session_info_changed delivery
		await Promise.resolve();
		assert.equal(
			fixture.complete.mock.calls.length,
			expectedCallsAtTurn.get(turn) ?? fixture.complete.mock.calls.length,
			`unexpected call count after turn ${turn}`,
		);
		// Extra injected settle on the same turn must never re-trigger
		await fixture.emit("agent_settled");
		await Promise.resolve();
	}

	assert.equal(fixture.complete.mock.calls.length, 4);
	assert.equal(fixture.mock.rawPi.getSessionName(), "Title 4");
});

test("auto-title handles triggerTurn equal to refreshInterval boundary (2)", async () => {
	const fixture = createRefreshFixture({
		settings: { triggerTurn: 2, refreshInterval: 2 },
	});
	await fixture.emit("session_start", { type: "session_start", reason: "new" });

	fixture.addTurn(1);
	await fixture.emit("agent_settled");
	assert.equal(fixture.complete.mock.calls.length, 0);

	fixture.addTurn(2);
	await fixture.emit("agent_settled");
	await fixture.emit("agent_settled");
	assert.equal(fixture.complete.mock.calls.length, 1);
	assert.equal(fixture.mock.rawPi.getSessionName(), "Title 1");

	fixture.addTurn(3);
	await fixture.emit("agent_settled");
	assert.equal(fixture.complete.mock.calls.length, 1);

	fixture.addTurn(4);
	await fixture.emit("agent_settled");
	assert.equal(fixture.complete.mock.calls.length, 2);
	assert.equal(fixture.mock.rawPi.getSessionName(), "Title 2");
});

test("auto-title does not overwrite manual names at refreshInterval turns", async () => {
	// 1. Pre-existing manual name on session_start
	const preExisting = createRefreshFixture({
		initialName: "Manual Initial Name",
		initialEntries: [
			{
				type: "session_info",
				id: "info-manual",
				parentId: null,
				timestamp: "2026-10-01T00:00:00Z",
				name: "Manual Initial Name",
			} as unknown as SessionEntry,
		],
	});
	await preExisting.emit("session_start", { type: "session_start", reason: "resume" });
	for (let turn = 1; turn <= 5; turn += 1) {
		preExisting.addTurn(turn);
		await preExisting.emit("agent_settled");
	}
	assert.equal(preExisting.complete.mock.calls.length, 0);
	assert.equal(preExisting.mock.rawPi.getSessionName(), "Manual Initial Name");

	// 2. Manual rename via /auto-title set after auto-title ran at turn 2
	const setMidSession = createRefreshFixture();
	await setMidSession.emit("session_start", { type: "session_start", reason: "new" });
	setMidSession.addTurn(1);
	setMidSession.addTurn(2);
	await setMidSession.emit("agent_settled");
	assert.equal(setMidSession.mock.rawPi.getSessionName(), "Title 1");

	await setMidSession.runCommand("set Keep My Name");
	setMidSession.addTurn(3);
	setMidSession.addTurn(4);
	setMidSession.addTurn(5);
	await setMidSession.emit("agent_settled");
	assert.equal(setMidSession.complete.mock.calls.length, 1);
	assert.equal(setMidSession.mock.rawPi.getSessionName(), "Keep My Name");

	// 3. External /name rename arriving while refresh generation is in flight
	const pending = pendingCompletion();
	let calls = 0;
	const midFlight = createRefreshFixture({
		complete: (...args) => {
			calls += 1;
			if (calls === 1) {
				return Promise.resolve({
					role: "assistant",
					content: [{ type: "text", text: "Auto Title 1" }],
				});
			}
			return pending.complete(...args);
		},
	});
	await midFlight.emit("session_start", { type: "session_start", reason: "new" });
	midFlight.addTurn(1);
	midFlight.addTurn(2);
	await midFlight.emit("agent_settled");
	assert.equal(midFlight.mock.rawPi.getSessionName(), "Auto Title 1");

	midFlight.addTurn(3);
	midFlight.addTurn(4);
	midFlight.addTurn(5);
	const refreshing = midFlight.emit("agent_settled");
	await pending.started;
	await midFlight.emit("session_info_changed", {
		type: "session_info_changed",
		name: "User Renamed In Flight",
	});
	midFlight.mock.rawPi.setSessionName("User Renamed In Flight");
	pending.resolve();
	await refreshing;
	assert.equal(midFlight.mock.rawPi.getSessionName(), "User Renamed In Flight");
});

test("auto-title resumes periodic recalibration from custom entry and stops after manual rename", async () => {
	const initialEntries: SessionEntry[] = [
		...userTurnEntries(1),
		...userTurnEntries(2),
		...userTurnEntries(3),
		...userTurnEntries(4),
		...userTurnEntries(5),
		{
			type: "session_info",
			id: "info-auto",
			parentId: null,
			timestamp: "2026-10-01T00:00:00Z",
			name: "Saved Auto Title",
		} as unknown as SessionEntry,
		{
			type: "custom",
			id: "custom-auto",
			parentId: "info-auto",
			timestamp: "2026-10-01T00:00:00Z",
			customType: "auto-title:generated",
			data: { name: "Saved Auto Title", turn: 5 },
		} as unknown as SessionEntry,
	];

	const resumed = createRefreshFixture({
		initialName: "Saved Auto Title",
		initialEntries,
	});
	await resumed.emit("session_start", { type: "session_start", reason: "resume" });

	// Still at turn 5: must not immediately regenerate on resume
	await resumed.emit("agent_settled");
	assert.equal(resumed.complete.mock.calls.length, 0);

	// Reach turn 10: must recalibrate because the resumed title was auto-generated
	for (let turn = 6; turn <= 10; turn += 1) {
		resumed.addTurn(turn);
		await resumed.emit("agent_settled");
	}
	assert.equal(resumed.complete.mock.calls.length, 1);
	assert.equal(resumed.mock.rawPi.getSessionName(), "Title 1");

	// Now simulate a manual rename stored after the custom entry, then resume again
	const manualAfterAuto = createRefreshFixture({
		initialName: "Manual Override",
		initialEntries: [
			...resumed.entries,
			{
				type: "session_info",
				id: "info-manual-after",
				parentId: null,
				timestamp: "2026-10-01T00:01:00Z",
				name: "Manual Override",
			} as unknown as SessionEntry,
		],
	});
	await manualAfterAuto.emit("session_start", { type: "session_start", reason: "resume" });
	for (let turn = 11; turn <= 15; turn += 1) {
		manualAfterAuto.addTurn(turn);
		await manualAfterAuto.emit("agent_settled");
	}
	assert.equal(manualAfterAuto.complete.mock.calls.length, 0);
	assert.equal(manualAfterAuto.mock.rawPi.getSessionName(), "Manual Override");
});
