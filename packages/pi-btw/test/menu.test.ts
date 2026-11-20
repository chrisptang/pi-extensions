import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import { createTuiHarness } from "@narumitw/pi-tui-kit/testing";
import { test } from "vitest";
import { createMockContext } from "../../../test/support.js";
import { runBtwMenuPreservingEditor, showBtwCommandMenu } from "../src/menu.js";
import { BTW_SETTINGS_FILE } from "../src/settings.js";

async function withMenu(
	run: (host: {
		settingsPath: string;
		tui: ReturnType<typeof createTuiHarness>;
		ctx: ExtensionCommandContext;
		notifications: ReturnType<typeof createMockContext>["notifications"];
	}) => Promise<void>,
): Promise<void> {
	const directory = await mkdtemp(join(tmpdir(), "pi-btw-menu-test-"));
	const tui = createTuiHarness({ width: 80, rows: 24 });
	const mock = createMockContext({
		mode: "tui",
		hasUI: true,
		custom: tui.custom,
		editorText: "draft",
	});
	try {
		await run({
			settingsPath: join(directory, BTW_SETTINGS_FILE),
			tui,
			ctx: mock.ctx,
			notifications: mock.notifications,
		});
	} finally {
		tui.dispose();
		await rm(directory, { recursive: true, force: true });
	}
}

async function openSettings(
	tui: ReturnType<typeof createTuiHarness>,
	hasActiveCard = false,
): Promise<void> {
	await tui.waitForOpen();
	tui.press("tui.select.down");
	if (hasActiveCard) tui.press("tui.select.down");
	assert.match(tui.render().join("\n"), /→ Settings/u);
	tui.press("tui.select.confirm");
	await tui.waitForPending();
	await tui.waitForOpen();
}

test("editor preservation finishes safely after its session context is replaced", async () => {
	let stale = false;
	const ctx = {
		mode: "tui",
		hasUI: true,
		ui: {
			getEditorText() {
				if (stale) throw new Error("Extension context is no longer active");
				return "draft";
			},
			setEditorText() {
				assert.fail("a replacement editor must not receive a stale draft");
			},
			custom: async (factory: (...args: never[]) => unknown) => {
				let result: unknown;
				factory(
					{} as never,
					{} as never,
					{} as never,
					((value: unknown) => {
						result = value;
					}) as never,
				);
				return result;
			},
		},
	} as never;

	const result = await runBtwMenuPreservingEditor(ctx, async (menuContext) => {
		const ui = menuContext.ui as ExtensionCommandContext["ui"];
		await ui.custom((_tui, _theme, _keybindings, done) => {
			stale = true;
			done("completed");
			return { render: () => [], invalidate() {} };
		});
		return { kind: "closed", reason: "close" };
	});

	assert.deepEqual(result, { kind: "closed", reason: "close" });
});

test("btw menu selects Ask a side question first and preserves the editor", async () => {
	await withMenu(async ({ settingsPath, tui, ctx }) => {
		const running = showBtwCommandMenu(ctx, {
			settingsPath,
			currentModelLabel: "anthropic/claude-sonnet",
			currentThinkingLevel: "low",
			availableThinkingLevels: ["off", "low", "medium", "high"],
		});
		await tui.waitForOpen();
		const rendered = tui.render(120).join("\n");
		assert.match(rendered, /Pi BTW/u);
		assert.match(rendered, /Same as main thread \(anthropic\/claude-sonnet\)/u);
		assert.match(rendered, /→ Ask a side question…/u);
		assert.doesNotMatch(rendered, /Dismiss active answer/u);
		assert.match(rendered, /Settings/u);
		tui.press("tui.select.confirm");

		assert.equal(await running, "ask");
		assert.equal(ctx.ui.getEditorText(), "draft");
		await assert.rejects(readFile(settingsPath, "utf8"), { code: "ENOENT" });
	});
});

test("btw menu exposes Dismiss active answer when a card is active", async () => {
	await withMenu(async ({ settingsPath, tui, ctx }) => {
		const running = showBtwCommandMenu(ctx, {
			settingsPath,
			currentThinkingLevel: "low",
			availableThinkingLevels: ["off", "low"],
			hasActiveCard: true,
		});
		await tui.waitForOpen();
		tui.press("tui.select.down");
		assert.match(tui.render().join("\n"), /→ Dismiss active answer/u);
		tui.press("tui.select.confirm");

		assert.equal(await running, "dismiss");
		assert.equal(ctx.ui.getEditorText(), "draft");
	});
});

test("btw settings save thinking level immediately while preserving unknown fields", async () => {
	await withMenu(async ({ settingsPath, tui, ctx, notifications }) => {
		await writeFile(
			settingsPath,
			'{"model":"test/side","future":{"kept":true},"thinkingLevel":"medium"}\n',
			"utf8",
		);
		const running = showBtwCommandMenu(ctx, {
			settingsPath,
			currentThinkingLevel: "medium",
			availableThinkingLevels: ["off", "low", "medium", "high"],
		});
		await openSettings(tui);
		assert.match(tui.render().join("\n"), /Thinking level\s+medium/u);
		tui.press("tui.select.confirm");
		await tui.waitForPending();
		await tui.waitForOpen();

		const saved = JSON.parse(await readFile(settingsPath, "utf8")) as Record<string, unknown>;
		assert.deepEqual(saved, {
			model: "test/side",
			future: { kept: true },
			thinkingLevel: "high",
		});
		assert.ok(notifications.some(({ message }) => /thinking level: high/i.test(message)));
		tui.press("ctrl+c");
		assert.equal(await running, "closed");
	});
});

test("btw settings reject failed saves and restore the prior displayed value", async () => {
	await withMenu(async ({ settingsPath, tui, ctx, notifications }) => {
		const running = showBtwCommandMenu(ctx, {
			settingsPath,
			currentThinkingLevel: "medium",
			availableThinkingLevels: ["off", "low", "medium", "high"],
			updateSettings: async () => {
				throw new Error("disk full\u001b]52;c;mock-terminal-payload\u0007");
			},
		});
		await openSettings(tui);
		tui.press("tui.select.confirm");
		await tui.waitForPending();
		await tui.waitForOpen();
		const narrow = tui.render(32);
		assert.ok(narrow.every((line) => visibleWidth(line) <= 32));
		assert.match(tui.render(80).join("\n"), /Thinking level\s+Same as main thread/u);
		const failureMessage = notifications[0]?.message ?? "";
		assert.match(failureMessage, /previous value remains active.*disk full/i);
		assert.equal(failureMessage.includes("\u0007"), false);
		await assert.rejects(readFile(settingsPath, "utf8"), { code: "ENOENT" });
		tui.press("ctrl+c");
		assert.equal(await running, "closed");
	});
});

test("btw menu exposes malformed settings as read-only", async () => {
	await withMenu(async ({ settingsPath, tui, ctx }) => {
		await writeFile(settingsPath, "{broken", "utf8");
		const running = showBtwCommandMenu(ctx, {
			settingsPath,
			currentThinkingLevel: "low",
			availableThinkingLevels: ["off", "low"],
		});
		await openSettings(tui);
		assert.match(tui.render().join("\n"), /Read only/u);
		assert.match(tui.render(240).join("\n"), /Fix .*pi-btw\.json before saving/u);
		tui.press("ctrl+c");
		assert.equal(await running, "closed");
		assert.equal(await readFile(settingsPath, "utf8"), "{broken");
	});
});

test("disposing btw settings aborts an in-flight save without notification", async () => {
	await withMenu(async ({ settingsPath, tui, ctx, notifications }) => {
		let started!: () => void;
		const saveStarted = new Promise<void>((resolve) => {
			started = resolve;
		});
		const running = showBtwCommandMenu(ctx, {
			settingsPath,
			currentThinkingLevel: "low",
			availableThinkingLevels: ["off", "low", "medium"],
			updateSettings: async (_patch, { signal }) => {
				started();
				return new Promise((_resolve, reject) => {
					signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
				});
			},
		});
		await openSettings(tui);
		tui.press("tui.select.confirm");
		await saveStarted;
		tui.dispose();

		assert.equal(await running, "closed");
		assert.deepEqual(notifications, []);
	});
});
