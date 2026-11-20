import assert from "node:assert/strict";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { type TUI, visibleWidth } from "@earendil-works/pi-tui";
import { test } from "vitest";
import { BtwInlineCardComponent, createBtwInputHandler } from "../src/inline-widget.js";

function createTestTheme(): Theme {
	return {
		fg: (role: string, text: string) => `<${role}>${text}</${role}>`,
		bg: (_role: string, text: string) => text,
		bold: (text: string) => `<b>${text}</b>`,
		italic: (text: string) => `<i>${text}</i>`,
		underline: (text: string) => `<u>${text}</u>`,
		strikethrough: (text: string) => `<s>${text}</s>`,
		inverse: (text: string) => text,
	} as unknown as Theme;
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

function createMockTui(rows = 30) {
	let renderRequests = 0;
	const tui = {
		mode: "inline" as const,
		terminal: { rows, columns: 100 },
		requestRender() {
			renderRequests += 1;
		},
		hasOverlay() {
			return false;
		},
	} as unknown as TUI;
	return {
		tui,
		get renderRequests() {
			return renderRequests;
		},
	};
}

test("inline card renders left warning bar, /btw header, markdown body, and dismiss footer", () => {
	const { tui } = createMockTui(30);
	const card = new BtwInlineCardComponent(tui, createTestTheme(), {
		question: "还没完成啊？这么慢的吗？",
		status: "done",
		loadingLabel: "",
		answer: "核对了 `origin/master` 的全部改动。\n\n1. 第一步\n2. 第二步",
	});
	try {
		const lines = card.render(160);
		assert.match(
			lines[0] ?? "",
			/<warning>│<\/warning> <b><warning>\/btw<\/warning><\/b> <b><text>还没完成啊？这么慢的吗？<\/text><\/b>/u,
		);
		assert.match(lines[1] ?? "", /^ <warning>│<\/warning>$/u);
		const joined = lines.join("\n");
		assert.match(joined, /<mdCode>origin\/master<\/mdCode>/u);
		assert.match(joined, /<muted>Enter\/Esc to dismiss<\/muted>/u);
		assert.equal(card.canToggleExpand(), false);
	} finally {
		card.dispose();
	}
});

test("inline card truncates long answers with screenshot footer and toggles inline expand/collapse", () => {
	const { tui } = createMockTui(40);
	const longAnswer = Array.from(
		{ length: 16 },
		(_, index) => `${index + 1}. Line item ${index + 1}`,
	).join("\n");
	const card = new BtwInlineCardComponent(
		tui,
		createPlainTheme(),
		{
			question: "Why is it slow?",
			status: "done",
			loadingLabel: "",
			answer: longAnswer,
		},
		{ collapsedMaxLines: 6 },
	);
	try {
		const collapsed = card.render(80);
		assert.equal(card.canToggleExpand(), true);
		assert.equal(card.isExpanded, false);
		assert.match(
			collapsed.at(-1) ?? "",
			/\.\.\. \(truncated\) - Tab to expand · Enter\/Esc to dismiss/u,
		);
		assert.equal(
			collapsed.some((line) => line.includes("Line item 16")),
			false,
		);

		assert.equal(card.toggleExpanded(), true);
		const expanded = card.render(80);
		assert.equal(card.isExpanded, true);
		assert.equal(
			expanded.some((line) => line.includes("Line item 16")),
			true,
		);
		assert.match(expanded.at(-1) ?? "", /Tab to collapse · Enter\/Esc to dismiss/u);

		assert.equal(card.toggleExpanded(), true);
		const recollapsed = card.render(80);
		assert.equal(card.isExpanded, false);
		assert.match(
			recollapsed.at(-1) ?? "",
			/\.\.\. \(truncated\) - Tab to expand · Enter\/Esc to dismiss/u,
		);
	} finally {
		card.dispose();
	}
});

test("inline card supports scrolling when expanded content exceeds terminal viewport height", () => {
	const { tui } = createMockTui(18);
	const hugeAnswer = Array.from({ length: 30 }, (_, index) => `Item ${index + 1}`).join("\n");
	const card = new BtwInlineCardComponent(
		tui,
		createPlainTheme(),
		{
			question: "Long list",
			status: "done",
			loadingLabel: "",
			answer: hugeAnswer,
		},
		{ collapsedMaxLines: 4 },
	);
	try {
		card.render(80);
		assert.equal(card.toggleExpanded(), true);
		const topView = card.render(80);
		assert.equal(card.isScrollable(), true);
		assert.match(
			topView.at(-1) ?? "",
			/↑\/↓ scroll \(1-\d+\/30\) · Tab to collapse · Enter\/Esc to dismiss/u,
		);
		assert.equal(
			topView.some((line) => line.includes("Item 1")),
			true,
		);
		assert.equal(
			topView.some((line) => line.includes("Item 30")),
			false,
		);

		assert.equal(card.scrollBy(50), true);
		const bottomView = card.render(80);
		assert.equal(
			bottomView.some((line) => line.includes("Item 30")),
			true,
		);
		assert.equal(
			bottomView.some((line) => line.includes("Item 1\b")),
			false,
		);
	} finally {
		card.dispose();
	}
});

test("inline card enforces width bounds including zero and tiny widths and sanitizes terminal controls", () => {
	const { tui } = createMockTui(24);
	const card = new BtwInlineCardComponent(tui, createPlainTheme(), {
		question: "Check\u001b]52;c;secret\u0007\u202e中文问题",
		status: "done",
		loadingLabel: "",
		answer:
			"Safe\u001b[31m red\u0007\u202e text with `very-long-identifier-that-wraps-across-lines` 和中文宽字符",
	});
	try {
		assert.deepEqual(card.render(0), []);
		for (const width of [1, 4, 8, 16, 32, 80]) {
			const lines = card.render(width);
			assert.ok(lines.length > 0, `expected output for width ${width}`);
			for (const line of lines) {
				assert.ok(
					visibleWidth(line) <= width,
					`line exceeded width ${width}: ${visibleWidth(line)} (${JSON.stringify(line)})`,
				);
				assert.equal(line.includes("\u0007"), false);
				assert.equal(line.includes("\u202e"), false);
			}
		}
	} finally {
		card.dispose();
	}
});

test("inline card shows loading and streaming states and stops its spinner when finished or disposed", async () => {
	const { tui } = createMockTui(24);
	const card = new BtwInlineCardComponent(
		tui,
		createPlainTheme(),
		{
			question: "Status?",
			status: "loading",
			loadingLabel: "Answering…",
			answer: "",
		},
		{ spinnerIntervalMs: 10 },
	);
	try {
		const loading = card.render(80).join("\n");
		assert.match(loading, /Answering…/u);
		assert.match(loading, /Esc to cancel/u);

		card.update({ status: "streaming", answer: "Partial answer" });
		const streaming = card.render(80).join("\n");
		assert.match(streaming, /Partial answer/u);
		assert.match(streaming, /Answering… · Esc to cancel/u);

		card.update({ status: "done", answer: "Final answer" });
		const done = card.render(80).join("\n");
		assert.match(done, /Final answer/u);
		assert.match(done, /Enter\/Esc to dismiss/u);

		card.update({ status: "error", error: "Network\u0007 down" });
		const errored = card.render(80).join("\n");
		assert.match(errored, /Error: Network down/u);
		assert.match(errored, /Enter\/Esc to dismiss/u);
	} finally {
		card.dispose();
	}
});

test("input handler intercepts Tab/Enter/Esc only when editor is empty, focused, and outside paste", () => {
	const { tui } = createMockTui(18);
	const longAnswer = Array.from({ length: 24 }, (_, index) => `Line ${index + 1}`).join("\n");
	const card = new BtwInlineCardComponent(
		tui,
		createPlainTheme(),
		{
			question: "Q",
			status: "done",
			loadingLabel: "",
			answer: longAnswer,
		},
		{ collapsedMaxLines: 4 },
	);
	card.render(80);

	let editorText = "";
	let overlayOpen = false;
	let expectedFocus = true;
	let cancelled = 0;
	let dismissed = 0;

	const handler = createBtwInputHandler({
		getCard: () => card,
		getEditorText: () => editorText,
		isOverlayOpen: () => overlayOpen,
		isExpectedFocus: () => expectedFocus,
		onCancel: () => {
			cancelled += 1;
		},
		onDismiss: () => {
			dismissed += 1;
		},
	});

	try {
		// Printable keys always pass through to the main editor.
		assert.equal(handler("a"), undefined);

		// When editor has text, Tab / Enter / Esc pass through.
		editorText = "typing";
		assert.equal(handler("\t"), undefined);
		assert.equal(handler("\r"), undefined);
		assert.equal(handler("\u001b"), undefined);
		editorText = "";

		// When an overlay or another component is focused, keys pass through.
		overlayOpen = true;
		assert.equal(handler("\u001b"), undefined);
		overlayOpen = false;
		expectedFocus = false;
		assert.equal(handler("\u001b"), undefined);
		expectedFocus = true;

		// Bracketed paste chunks never trigger Tab/Enter/Esc actions.
		assert.equal(handler("\u001b[200~hello\t"), undefined);
		assert.equal(handler("\r"), undefined);
		assert.equal(handler("world\u001b[201~"), undefined);

		// Kitty key release events are ignored.
		assert.equal(handler("\u001b[27;1:3u"), undefined);

		// Tab toggles expansion when truncated and consumes the key.
		assert.deepEqual(handler("\t"), { consume: true });
		assert.equal(card.isExpanded, true);
		card.render(80);
		assert.equal(card.isScrollable(), true);

		// Down/Up scroll when expanded and scrollable.
		assert.deepEqual(handler("\u001b[B"), { consume: true });
		assert.deepEqual(handler("\u001b[A"), { consume: true });

		// Tab collapses back.
		assert.deepEqual(handler("\t"), { consume: true });
		assert.equal(card.isExpanded, false);

		// Enter and Esc dismiss a completed card.
		assert.deepEqual(handler("\r"), { consume: true });
		assert.equal(dismissed, 1);
		assert.deepEqual(handler("\u001b"), { consume: true });
		assert.equal(dismissed, 2);

		// While active/streaming, Esc and Ctrl+C cancel; Enter does not dismiss.
		card.update({ status: "streaming", answer: longAnswer });
		assert.equal(handler("\r"), undefined);
		assert.deepEqual(handler("\u001b"), { consume: true });
		assert.equal(cancelled, 1);
		assert.deepEqual(handler("\u0003"), { consume: true });
		assert.equal(cancelled, 2);
	} finally {
		card.dispose();
	}
});
