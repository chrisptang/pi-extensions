import type {
	KeybindingsManager as AppKeybindingsManager,
	CustomEditor,
} from "@earendil-works/pi-coding-agent";
import {
	CURSOR_MARKER,
	type EditorTheme,
	KeybindingsManager,
	type KeyId,
	type TUI,
	TUI_KEYBINDINGS,
	visibleWidth,
} from "@earendil-works/pi-tui";

const TEST_KEYBINDINGS = {
	...TUI_KEYBINDINGS,
	"app.interrupt": { defaultKeys: "escape" as KeyId },
	"app.exit": { defaultKeys: "ctrl+d" as KeyId },
	"app.clear": { defaultKeys: "ctrl+c" as KeyId },
	"app.clipboard.pasteImage": { defaultKeys: "ctrl+v" as KeyId },
	"app.model.select": { defaultKeys: "ctrl+l" as KeyId },
	"app.tools.expand": { defaultKeys: "ctrl+o" as KeyId },
};

function makeKeybindings(overrides: Record<string, KeyId | KeyId[]> = {}): AppKeybindingsManager {
	return new KeybindingsManager(TEST_KEYBINDINGS, overrides) as unknown as AppKeybindingsManager;
}

import { describe, expect, it, vi } from "vitest";
import { createHistoryEditorFactory } from "../../pi-history/src/editor.js";
import {
	createSuggestionEditorFactory,
	renderGhostEditorLine,
	SuggestionEditorController,
} from "../src/editor.js";
import {
	classifySuggestionInput,
	encodeKeyProbe,
	type KeybindingMatcher,
	parseKeyDescriptor,
	resolveAcceptHint,
} from "../src/keybindings.js";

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

function createFakeTui(): TUI & { renderCalls: number } {
	const tui = {
		renderCalls: 0,
		terminal: { columns: 80, rows: 24 },
		requestRender() {
			this.renderCalls += 1;
		},
	};
	return tui as unknown as TUI & { renderCalls: number };
}

function createTheme(code: string) {
	return {
		fg(color: "muted" | "dim", text: string) {
			const sgr = color === "muted" ? `38;5;${code}` : `2;38;5;${code}`;
			return `\x1b[${sgr}m${text}\x1b[0m`;
		},
	};
}

describe("keybindings parsing, classification, and accept hints", () => {
	it.each([
		["esc", "escape", "Esc"],
		["ESCAPE", "escape", "Esc"],
		["return", "enter", "Enter"],
		["enter", "enter", "Enter"],
		["shift+ctrl+f", "ctrl+shift+f", "ctrl+shift+f"],
		["ctrl+shift+f", "ctrl+shift+f", "ctrl+shift+f"],
		["alt+right", "alt+right", "alt+→"],
		["ctrl++", "ctrl++", "ctrl++"],
	])("normalizes %s to canonical %s (%s)", (raw, canonical, label) => {
		const parsed = parseKeyDescriptor(raw);
		expect(parsed?.canonical).toBe(canonical);
		expect(parsed?.displayLabel).toBe(label);
	});

	it.each(["", "   ", "ctrl+", "+a", "ctrl+ctrl+a", "meta+a", "unknownkey", "ctrl+a\nb"])(
		"rejects invalid key descriptor %j",
		(raw) => {
			expect(parseKeyDescriptor(raw)).toBeUndefined();
		},
	);

	it("accounts for legacy collisions and terminal-mode reachability", () => {
		const tabParsed = parseKeyDescriptor("tab");
		const ctrlIParsed = parseKeyDescriptor("ctrl+i");
		const enterParsed = parseKeyDescriptor("enter");
		const ctrlMParsed = parseKeyDescriptor("ctrl+m");
		const escParsed = parseKeyDescriptor("esc");
		const ctrlBracketParsed = parseKeyDescriptor("ctrl+[");
		const superRight = parseKeyDescriptor("super+right");

		expect(tabParsed && encodeKeyProbe(tabParsed, "legacy")).toBe("\t");
		expect(ctrlIParsed && encodeKeyProbe(ctrlIParsed, "legacy")).toBe("\t");
		expect(ctrlIParsed && encodeKeyProbe(ctrlIParsed, "kitty")).toBe("\x1b[105;5u");
		expect(enterParsed && encodeKeyProbe(enterParsed, "legacy")).toBe("\r");
		expect(ctrlMParsed && encodeKeyProbe(ctrlMParsed, "legacy")).toBe("\r");
		expect(escParsed && encodeKeyProbe(escParsed, "legacy")).toBe("\x1b");
		expect(ctrlBracketParsed && encodeKeyProbe(ctrlBracketParsed, "legacy")).toBe("\x1b");
		expect(superRight && encodeKeyProbe(superRight, "legacy")).toBeUndefined();
		expect(superRight && encodeKeyProbe(superRight, "kitty")).toBe("\x1b[1;9C");
	});

	it("accepts tab and cursorRight (right and ctrl+f), dismisses on app.interrupt, and skips key releases", () => {
		const kb = makeKeybindings() as unknown as KeybindingMatcher;
		expect(classifySuggestionInput("\t", kb)).toBe("accept");
		expect(classifySuggestionInput("\x1b[C", kb)).toBe("accept");
		expect(classifySuggestionInput("\x06", kb)).toBe("accept");
		expect(classifySuggestionInput("\x1b", kb)).toBe("dismiss");
		expect(classifySuggestionInput("a", kb)).toBe("pass");
		// Kitty key-release event for Tab (event type 3).
		expect(classifySuggestionInput("\x1b[9;1:3u", kb)).toBe("pass");
		expect(resolveAcceptHint(kb, { terminalMode: "legacy" })).toBe("Tab / →");
	});

	it("respects remapped app.* precedence and falls back to the first unshadowed candidate", () => {
		const kb = makeKeybindings({
			"app.model.select": "right",
			"tui.editor.cursorRight": ["right", "ctrl+f"],
			"app.clear": "ctrl+l",
		}) as unknown as KeybindingMatcher;
		const registered = ["app.model.select", "app.clear"];
		expect(classifySuggestionInput("\x1b[C", kb, { registeredAppActions: registered })).toBe(
			"pass",
		);
		expect(classifySuggestionInput("\x06", kb, { registeredAppActions: registered })).toBe(
			"accept",
		);
		expect(classifySuggestionInput("\x0c", kb, { registeredAppActions: registered })).toBe(
			"clear-and-pass",
		);
		expect(
			resolveAcceptHint(kb, { registeredAppActions: registered, terminalMode: "legacy" }),
		).toBe("Tab / ctrl+f");
	});

	it("handles legacy ctrl+i collision with tab when an app action binds ctrl+i", () => {
		const kb = makeKeybindings({
			"app.tools.expand": "ctrl+i",
		}) as unknown as KeybindingMatcher;
		const registered = ["app.tools.expand"];
		expect(classifySuggestionInput("\t", kb, { registeredAppActions: registered })).toBe("pass");
		expect(
			resolveAcceptHint(kb, { registeredAppActions: registered, terminalMode: "legacy" }),
		).toBe("→");
	});

	it("handles custom kitty-only accept binding in hint calculation", () => {
		const kb = makeKeybindings({
			"tui.input.tab": "super+tab",
			"tui.editor.cursorRight": "right",
		}) as unknown as KeybindingMatcher;
		expect(resolveAcceptHint(kb, { terminalMode: "legacy" })).toBe("→");
		expect(resolveAcceptHint(kb, { terminalMode: "kitty" })).toBe("super+Tab / →");
	});
});

describe("ghost editor rendering and input interception", () => {
	it("bounds width including width=0/1, handles CJK graphemes, strips ANSI, and emits CURSOR_MARKER only when focused", () => {
		expect(
			renderGhostEditorLine({ suggestion: "Run tests", width: 0, paddingX: 0, focused: true }),
		).toBe("");

		const narrowCjk = renderGhostEditorLine({
			suggestion: "运行测试",
			width: 1,
			paddingX: 0,
			focused: true,
		});
		expect(narrowCjk).toContain(CURSOR_MARKER);
		expect(visibleWidth(narrowCjk)).toBe(1);

		const focusedCjk = renderGhostEditorLine({
			suggestion: "\x1b[31m运行全部测试\x1b[0m",
			width: 24,
			paddingX: 1,
			focused: true,
			hint: "Tab / →",
			theme: createTheme("244"),
		});
		expect(focusedCjk).toContain(CURSOR_MARKER);
		expect(focusedCjk).not.toContain("\x1b[31m");
		expect(focusedCjk).toContain("\x1b[7m运\x1b[27m");
		expect(focusedCjk).toContain("\x1b[38;5;244m行全部测试\x1b[0m");
		expect(focusedCjk).toContain("\x1b[2;38;5;244m  Tab / →\x1b[0m");
		expect(visibleWidth(focusedCjk)).toBe(24);

		const unfocused = renderGhostEditorLine({
			suggestion: "Run tests",
			width: 24,
			paddingX: 2,
			focused: false,
			hint: "Tab / →",
			theme: createTheme("240"),
		});
		expect(unfocused).not.toContain(CURSOR_MARKER);
		expect(unfocused).toContain("\x1b[38;5;240mRun tests\x1b[0m");
		expect(visibleWidth(unfocused)).toBe(24);
	});

	it("reads the theme lazily and hides ghost text when autocomplete is open or editor is non-empty", () => {
		let currentTheme = createTheme("244");
		const controller = new SuggestionEditorController({
			getTheme: () => currentTheme,
			onUserEdit: () => {},
		});
		const tui = createFakeTui();
		const kb = makeKeybindings();
		const editor = createSuggestionEditorFactory(controller, { terminalMode: "legacy" })(
			tui,
			plainEditorTheme,
			kb,
		) as CustomEditor;

		editor.focused = true;
		controller.setSuggestion("Run npm test");
		expect(editor.render(40)[1]).toContain("\x1b[38;5;244m");

		currentTheme = createTheme("250");
		expect(editor.render(40)[1]).toContain("\x1b[38;5;250m");

		const originalIsShowing = editor.isShowingAutocomplete.bind(editor);
		editor.isShowingAutocomplete = () => true;
		expect(editor.render(40)[1]).not.toContain("\x1b[38;5;250m");
		editor.isShowingAutocomplete = originalIsShowing;

		editor.setText("draft");
		expect(controller.getSuggestion()).toBe("Run npm test");
		expect(editor.render(40)[1]).not.toContain("\x1b[38;5;250m");

		editor.setText("");
		expect(editor.render(40)[1]).toContain("\x1b[38;5;250m");
	});

	it("accepts on Tab, Right, and Ctrl+F without auto-submitting, and preserves undo", () => {
		for (const sequence of ["\t", "\x1b[C", "\x06"]) {
			const onUserEdit = vi.fn();
			const onSubmit = vi.fn();
			const controller = new SuggestionEditorController({
				getTheme: () => createTheme("t"),
				onUserEdit,
			});
			const tui = createFakeTui();
			const kb = makeKeybindings();
			const editor = createSuggestionEditorFactory(controller, { terminalMode: "legacy" })(
				tui,
				plainEditorTheme,
				kb,
			) as CustomEditor;
			editor.onSubmit = onSubmit;
			controller.setSuggestion("Commit these changes");

			editor.handleInput(sequence);
			expect(editor.getText()).toBe("Commit these changes");
			expect(controller.getSuggestion()).toBeUndefined();
			expect(onSubmit).not.toHaveBeenCalled();
			expect(onUserEdit).toHaveBeenCalledTimes(1);

			// Undo restores the empty editor snapshot created by setText().
			editor.handleInput("\x1f");
			expect(editor.getText()).toBe("");
		}
	});

	it("supports non-default cursorRight binding and dismisses on Esc without calling onEscape", () => {
		const controller = new SuggestionEditorController({
			getTheme: () => undefined,
			onUserEdit: () => {},
		});
		const tui = createFakeTui();
		const kb = makeKeybindings({
			"tui.editor.cursorRight": "alt+l",
		});
		const editor = createSuggestionEditorFactory(controller, { terminalMode: "legacy" })(
			tui,
			plainEditorTheme,
			kb,
		) as CustomEditor;
		const onEscape = vi.fn();
		editor.onEscape = onEscape;

		controller.setSuggestion("Inspect git diff");
		editor.handleInput("\x1b");
		expect(controller.getSuggestion()).toBeUndefined();
		expect(editor.getText()).toBe("");
		expect(onEscape).not.toHaveBeenCalled();

		controller.setSuggestion("Inspect git diff");
		editor.handleInput("\x1bl");
		expect(editor.getText()).toBe("Inspect git diff");
	});

	it("evaluates onExtensionShortcut at most once and respects its return value", () => {
		const controller = new SuggestionEditorController({
			getTheme: () => undefined,
			onUserEdit: () => {},
		});
		const tui = createFakeTui();
		const kb = makeKeybindings();
		const editor = createSuggestionEditorFactory(controller, { terminalMode: "legacy" })(
			tui,
			plainEditorTheme,
			kb,
		) as CustomEditor;

		const blockingShortcut = vi.fn(() => true);
		editor.onExtensionShortcut = blockingShortcut;
		controller.setSuggestion("Run build");
		editor.handleInput("\t");
		expect(blockingShortcut).toHaveBeenCalledTimes(1);
		expect(editor.getText()).toBe("");
		expect(controller.getSuggestion()).toBe("Run build");

		const passthroughShortcut = vi.fn(() => false);
		editor.onExtensionShortcut = passthroughShortcut;
		editor.handleInput("x");
		expect(passthroughShortcut).toHaveBeenCalledTimes(1);
		expect(editor.getText()).toBe("x");
		expect(controller.getSuggestion()).toBe("Run build");
		expect(editor.render(40)[1]).not.toContain("Run build");
	});

	it("does not accept ghost text during cross-chunk bracketed paste or jump mode", () => {
		const controller = new SuggestionEditorController({
			getTheme: () => undefined,
			onUserEdit: () => {},
		});
		const tui = createFakeTui();
		const kb = makeKeybindings();
		const editor = createSuggestionEditorFactory(controller, { terminalMode: "legacy" })(
			tui,
			plainEditorTheme,
			kb,
		) as CustomEditor;

		controller.setSuggestion("Should not accept");
		editor.handleInput("\x1b[200~hello\t");
		expect(controller.getSuggestion()).toBe("Should not accept");
		editor.handleInput("world\x1b[201~\t");
		expect(editor.getText()).toContain("hello");
		expect(editor.getText()).toContain("world");
		expect(editor.getText()).not.toContain("Should not accept");
		expect(controller.getSuggestion()).toBe("Should not accept");

		editor.setText("");
		controller.setSuggestion("Stay hidden during jump");
		Reflect.set(editor, "jumpMode", "forward");
		editor.handleInput("\x1b[C");
		expect(editor.getText()).toBe("");
	});

	it("preserves duck-typed CustomEditor properties and chains cleanly with pi-history in both orders", () => {
		const tui = createFakeTui();
		const kb = makeKeybindings();

		// Order 1: history installed first, prompt-suggestion wraps history.
		const controllerA = new SuggestionEditorController({
			getTheme: () => undefined,
			onUserEdit: () => {},
		});
		const historyFirst = createSuggestionEditorFactory(controllerA, {
			previousFactory: createHistoryEditorFactory(["older prompt", "latest prompt"]),
			terminalMode: "legacy",
		})(tui, plainEditorTheme, kb) as CustomEditor & { embedWorkingStatus?: boolean };
		expect(historyFirst.embedWorkingStatus).toBe(true);
		expect(historyFirst.actionHandlers).toBeInstanceOf(Map);
		controllerA.setSuggestion("Next step A");
		historyFirst.handleInput("\t");
		expect(historyFirst.getText()).toBe("Next step A");
		historyFirst.setText("");
		historyFirst.handleInput("\x1b[A");
		expect(historyFirst.getText()).toBe("latest prompt");

		// Order 2: prompt-suggestion installed first, history wraps prompt-suggestion.
		const controllerB = new SuggestionEditorController({
			getTheme: () => undefined,
			onUserEdit: () => {},
		});
		const suggestionFirst = createHistoryEditorFactory(
			["older prompt", "latest prompt"],
			createSuggestionEditorFactory(controllerB, { terminalMode: "legacy" }),
		)(tui, plainEditorTheme, kb) as CustomEditor & { embedWorkingStatus?: boolean };
		expect(suggestionFirst.embedWorkingStatus).toBe(true);
		expect(suggestionFirst.actionHandlers).toBeInstanceOf(Map);
		controllerB.setSuggestion("Next step B");
		suggestionFirst.handleInput("\x1b[C");
		expect(suggestionFirst.getText()).toBe("Next step B");
		suggestionFirst.setText("");
		suggestionFirst.handleInput("\x1b[A");
		expect(suggestionFirst.getText()).toBe("latest prompt");
	});

	it("previews long multiline suggestions on one width-safe line while inserting the full text on accept", () => {
		const controller = new SuggestionEditorController({
			getTheme: () => createTheme("244"),
			onUserEdit: () => {},
		});
		const tui = createFakeTui();
		const kb = makeKeybindings();
		const editor = createSuggestionEditorFactory(controller, { terminalMode: "legacy" })(
			tui,
			plainEditorTheme,
			kb,
		) as CustomEditor;
		editor.focused = true;

		const longFirst = `第一行：${"继续补充验证用例".repeat(35)}`;
		const multiline = `${longFirst}\n\x1b[31m第二行：顺便检查 git diff\x1b[0m`;
		controller.setSuggestion(multiline);

		const previewLine = editor.render(40)[1] ?? "";
		expect(visibleWidth(previewLine)).toBe(40);
		expect(previewLine).not.toContain("\n");
		expect(previewLine).not.toContain("\x1b[31m");

		editor.handleInput("\t");
		expect(editor.getText()).toBe(`${longFirst}\n第二行：顺便检查 git diff`);
	});

	it("restores the cached ghost suggestion when typed text is deleted back to empty, while Esc dismisses it", () => {
		const controller = new SuggestionEditorController({
			getTheme: () => createTheme("244"),
			onUserEdit: () => {},
		});
		const tui = createFakeTui();
		const kb = makeKeybindings();
		const editor = createSuggestionEditorFactory(controller, { terminalMode: "legacy" })(
			tui,
			plainEditorTheme,
			kb,
		) as CustomEditor;
		editor.focused = true;

		controller.setSuggestion("Run the test suite");
		expect(editor.render(40)[1]).toContain("\x1b[38;5;244m");

		// Typing hides ghost text without discarding the cache.
		editor.handleInput("h");
		editor.handleInput("i");
		expect(editor.getText()).toBe("hi");
		expect(editor.render(40)[1]).not.toContain("\x1b[38;5;244m");

		// Deleting back to empty restores the cached ghost text and allows accepting it.
		editor.handleInput("\x7f");
		expect(editor.getText()).toBe("h");
		expect(editor.render(40)[1]).not.toContain("\x1b[38;5;244m");

		editor.handleInput("\x7f");
		expect(editor.getText()).toBe("");
		expect(editor.render(40)[1]).toContain("\x1b[38;5;244m");

		editor.handleInput("\t");
		expect(editor.getText()).toBe("Run the test suite");
		expect(controller.getSuggestion()).toBeUndefined();

		// Explicit Esc dismisses permanently (typing and deleting afterwards does not bring it back).
		editor.setText("");
		controller.setSuggestion("Check git status");
		editor.handleInput("\x1b");
		expect(controller.getSuggestion()).toBeUndefined();
		editor.handleInput("a");
		editor.handleInput("\x7f");
		expect(editor.getText()).toBe("");
		expect(editor.render(40)[1]).not.toContain("\x1b[38;5;244m");
	});
});
