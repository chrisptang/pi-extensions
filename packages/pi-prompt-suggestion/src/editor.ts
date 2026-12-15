import {
	CustomEditor,
	type ExtensionUIContext,
	type KeybindingsManager,
} from "@earendil-works/pi-coding-agent";
import {
	CURSOR_MARKER,
	type EditorComponent,
	type TUI,
	truncateToWidth,
	visibleWidth,
} from "@earendil-works/pi-tui";
import { sanitizeTerminalText } from "@narumitw/pi-tui-kit/terminal-text";
import { segmentGraphemes } from "./generator.js";
import {
	classifySuggestionInput,
	type KeybindingMatcher,
	resolveAcceptHint,
	type TerminalKeyMode,
} from "./keybindings.js";

const PASTE_START = "\x1b[200~";
const PASTE_END = "\x1b[201~";
const MIN_GHOST_TAIL_WIDTH_FOR_HINT = 8;

type EditorFactory = NonNullable<Parameters<ExtensionUIContext["setEditorComponent"]>[0]>;

type InternalEditorShape = EditorComponent & {
	focused?: boolean;
	paddingX?: number;
	jumpMode?: unknown;
	actionHandlers?: unknown;
	onExtensionShortcut?: (data: string) => boolean;
	isShowingAutocomplete?: () => boolean;
	getPaddingX?: () => number;
};

interface AttachedEditor {
	tui: Pick<TUI, "requestRender">;
	editor: InternalEditorShape;
}

export interface SuggestionThemeLike {
	fg(color: "muted" | "dim", text: string): string;
}

export interface SuggestionEditorControllerOptions {
	getTheme: () => SuggestionThemeLike | undefined;
	onUserEdit: () => void;
}

/**
 * Shared state bridge between the extension lifecycle and the wrapped editor instance.
 */
export class SuggestionEditorController {
	private suggestion: string | undefined;
	private attached: AttachedEditor | undefined;
	private readonly getTheme: () => SuggestionThemeLike | undefined;
	private readonly onUserEdit: () => void;

	constructor(options: SuggestionEditorControllerOptions) {
		this.getTheme = options.getTheme;
		this.onUserEdit = options.onUserEdit;
	}

	attach(tui: Pick<TUI, "requestRender">, editor: EditorComponent): void {
		this.attached = { tui, editor: editor as InternalEditorShape };
	}

	detach(): void {
		this.attached = undefined;
		this.suggestion = undefined;
	}

	getSuggestion(): string | undefined {
		return this.suggestion;
	}

	isEditorEmpty(): boolean {
		return (this.attached?.editor.getText().length ?? 0) === 0;
	}

	setSuggestion(next: string | undefined): void {
		const normalized = next
			? next
					.replace(/\r\n/g, "\n")
					.replace(/\r/g, "\n")
					.split("\n")
					.map((line) => sanitizeTerminalText(line))
					.join("\n")
					.trim()
			: undefined;
		const value = normalized && normalized.length > 0 ? normalized : undefined;
		if (value === this.suggestion) return;
		this.suggestion = value;
		this.attached?.tui.requestRender();
	}

	clearSuggestion(): void {
		this.setSuggestion(undefined);
	}

	notifyUserEdited(): void {
		const hadSuggestion = this.suggestion !== undefined;
		this.onUserEdit();
		if (hadSuggestion) this.attached?.tui.requestRender();
	}

	readTheme(): SuggestionThemeLike | undefined {
		return this.getTheme();
	}
}

export interface RenderGhostLineOptions {
	suggestion: string;
	width: number;
	paddingX: number;
	focused: boolean;
	hint?: string;
	theme?: SuggestionThemeLike;
}

/**
 * Render the single content row of an empty Pi editor overlaid with inline ghost text.
 *
 * Uses lazy theme styling (`muted` for ghost text, `dim` for the accept key hint),
 * emits `CURSOR_MARKER` only while focused, and strictly stays within `width` columns.
 */
export function renderGhostEditorLine(options: RenderGhostLineOptions): string {
	const { width, focused, theme } = options;
	if (width <= 0) return "";

	const cleanText = sanitizeTerminalText(options.suggestion).replace(/\s+/gu, " ").trim();
	if (!cleanText) return " ".repeat(width);

	const clampedPad = clampPaddingX(options.paddingX, width);
	const contentWidth = Math.max(0, width - clampedPad * 2);
	if (contentWidth <= 0) return " ".repeat(width);

	const styleMuted = (text: string): string =>
		text ? (theme ? theme.fg("muted", text) : text) : "";
	const styleDim = (text: string): string => (text ? (theme ? theme.fg("dim", text) : text) : "");

	const cleanHint = options.hint ? sanitizeTerminalText(options.hint).trim() : "";
	const hintBlock = cleanHint ? `  ${cleanHint}` : "";
	const hintWidth = hintBlock ? visibleWidth(hintBlock) : 0;

	let body = "";
	if (focused) {
		const segments = segmentGraphemes(cleanText);
		const first = segments[0] ?? " ";
		const firstWidth = visibleWidth(first);
		if (firstWidth > contentWidth) {
			body = `${CURSOR_MARKER}\x1b[7m \x1b[27m`;
		} else {
			const rest = segments.slice(1).join("");
			const restAvailable = contentWidth - firstWidth;
			const restFormatted = formatGhostTail(
				rest,
				restAvailable,
				hintBlock,
				hintWidth,
				styleMuted,
				styleDim,
			);
			body = `${CURSOR_MARKER}\x1b[7m${first}\x1b[27m${restFormatted}`;
		}
	} else {
		body = formatGhostTail(cleanText, contentWidth, hintBlock, hintWidth, styleMuted, styleDim);
	}

	const leftPad = " ".repeat(clampedPad);
	let line = `${leftPad}${body}`;
	const currentWidth = visibleWidth(line);
	if (currentWidth < width) {
		line += " ".repeat(width - currentWidth);
	} else if (currentWidth > width) {
		line = truncateToWidth(line, width, "");
		const trimmedWidth = visibleWidth(line);
		if (trimmedWidth < width) line += " ".repeat(width - trimmedWidth);
	}
	return line;
}

export interface CreateSuggestionEditorFactoryOptions {
	previousFactory?: EditorFactory;
	terminalMode?: TerminalKeyMode;
}

/**
 * Wrap Pi's editor factory in place so duck-typed `CustomEditor` properties
 * (`actionHandlers`, `onEscape`, `onCtrlD`, `onPasteImage`, `onExtensionShortcut`,
 * `embedWorkingStatus`, `setWorkingStatusIndicator`, `addToHistory`, etc.) stay intact.
 */
export function createSuggestionEditorFactory(
	controller: SuggestionEditorController,
	options: CreateSuggestionEditorFactoryOptions = {},
): EditorFactory {
	const { previousFactory, terminalMode } = options;
	return (tui, editorTheme, keybindings) => {
		const editor = (
			previousFactory
				? previousFactory(tui, editorTheme, keybindings)
				: new CustomEditor(tui, editorTheme, keybindings, { embedWorkingStatus: true })
		) as InternalEditorShape;

		controller.attach(tui, editor);

		let paddingX = readInitialPaddingX(editor);
		let inBracketedPaste = false;

		const originalRender = editor.render.bind(editor);
		const originalHandleInput = editor.handleInput.bind(editor);
		const originalSetText = editor.setText.bind(editor);
		const originalSetPaddingX = editor.setPaddingX?.bind(editor);

		if (originalSetPaddingX) {
			editor.setPaddingX = (nextPadding: number) => {
				if (Number.isFinite(nextPadding)) {
					paddingX = Math.max(0, Math.floor(nextPadding));
				}
				originalSetPaddingX(nextPadding);
			};
		}

		editor.setText = (text: string) => {
			const wasNonEmpty = editor.getText().length > 0;
			originalSetText(text);
			if (editor.getText().length > 0) {
				controller.notifyUserEdited();
			} else if (wasNonEmpty && controller.getSuggestion() !== undefined) {
				tui.requestRender();
			}
		};

		editor.render = (width: number): string[] => {
			const lines = originalRender(width);
			const suggestion = controller.getSuggestion();
			if (
				!suggestion ||
				width <= 0 ||
				lines.length < 3 ||
				editor.getText().length > 0 ||
				editor.isShowingAutocomplete?.() === true
			) {
				return lines;
			}

			const livePadding = readInitialPaddingX(editor, paddingX);
			const hint = resolveAcceptHint(keybindings as unknown as KeybindingMatcher, {
				registeredAppActions: getRegisteredAppActions(editor),
				terminalMode,
			});
			const nextLines = [...lines];
			nextLines[1] = renderGhostEditorLine({
				suggestion,
				width,
				paddingX: livePadding,
				focused: editor.focused === true,
				hint,
				theme: controller.readTheme(),
			});
			return nextLines;
		};

		const delegateInput = (data: string, suppressExtensionShortcut: boolean): void => {
			if (!suppressExtensionShortcut) {
				originalHandleInput(data);
				return;
			}
			const savedShortcut = editor.onExtensionShortcut;
			editor.onExtensionShortcut = undefined;
			try {
				originalHandleInput(data);
			} finally {
				if (editor.onExtensionShortcut === undefined) {
					editor.onExtensionShortcut = savedShortcut;
				}
			}
		};

		const handleNonPasteInput = (data: string): void => {
			const suggestion = controller.getSuggestion();
			if (
				!suggestion ||
				editor.getText().length > 0 ||
				editor.isShowingAutocomplete?.() === true ||
				editor.jumpMode != null
			) {
				delegateInput(data, false);
				if (editor.getText().length > 0) controller.notifyUserEdited();
				return;
			}

			let shortcutEvaluated = false;
			if (typeof editor.onExtensionShortcut === "function") {
				shortcutEvaluated = true;
				if (editor.onExtensionShortcut(data)) {
					if (editor.getText().length > 0) controller.notifyUserEdited();
					return;
				}
			}

			// Note: Pi's `shouldTriggerFileCompletion` returns true even on an empty line.
			// While a ghost suggestion is visible, `tui.input.tab` intentionally accepts the
			// suggestion first; pressing `app.interrupt` (Esc by default) dismisses it so Tab
			// returns to normal file completion immediately.
			const decision = classifySuggestionInput(
				data,
				keybindings as unknown as KeybindingsManager as unknown as KeybindingMatcher,
				{
					registeredAppActions: getRegisteredAppActions(editor),
				},
			);

			if (decision === "accept") {
				controller.clearSuggestion();
				controller.notifyUserEdited();
				originalSetText(suggestion);
				tui.requestRender();
				return;
			}
			if (decision === "dismiss") {
				controller.clearSuggestion();
				return;
			}
			if (decision === "clear-and-pass") {
				controller.clearSuggestion();
				delegateInput(data, shortcutEvaluated);
				if (editor.getText().length > 0) controller.notifyUserEdited();
				return;
			}

			delegateInput(data, shortcutEvaluated);
			if (editor.getText().length > 0) controller.notifyUserEdited();
		};

		editor.handleInput = (data: string): void => {
			if (!data) {
				delegateInput(data, false);
				return;
			}
			const split = splitBracketedPaste(data, inBracketedPaste);
			inBracketedPaste = split.inPaste;
			for (const chunk of split.chunks) {
				if (chunk.isPaste) {
					delegateInput(chunk.text, false);
					if (editor.getText().length > 0) controller.notifyUserEdited();
				} else {
					handleNonPasteInput(chunk.text);
				}
			}
		};

		return editor;
	};
}

function formatGhostTail(
	text: string,
	availableWidth: number,
	hintBlock: string,
	hintWidth: number,
	styleMuted: (value: string) => string,
	styleDim: (value: string) => string,
): string {
	if (availableWidth <= 0) return "";
	const textWidth = visibleWidth(text);
	if (hintWidth > 0 && textWidth + hintWidth <= availableWidth) {
		return `${styleMuted(text)}${styleDim(hintBlock)}`;
	}
	const minTailForHint = Math.min(textWidth, MIN_GHOST_TAIL_WIDTH_FOR_HINT);
	if (hintWidth > 0 && availableWidth - hintWidth >= Math.max(1, minTailForHint)) {
		const textBudget = availableWidth - hintWidth;
		const truncated = truncateGhostText(text, textBudget);
		return `${styleMuted(truncated)}${styleDim(hintBlock)}`;
	}
	return styleMuted(truncateGhostText(text, availableWidth));
}

function truncateGhostText(text: string, maxWidth: number): string {
	if (maxWidth <= 0 || !text) return "";
	if (visibleWidth(text) <= maxWidth) return text;
	return maxWidth >= 2 ? truncateToWidth(text, maxWidth, "…") : truncateToWidth(text, maxWidth, "");
}

function clampPaddingX(paddingX: number, width: number): number {
	const safePadding = Number.isFinite(paddingX) ? Math.max(0, Math.floor(paddingX)) : 0;
	return Math.min(safePadding, Math.max(0, Math.floor((width - 1) / 2)));
}

function readInitialPaddingX(editor: InternalEditorShape, fallback = 0): number {
	if (typeof editor.getPaddingX === "function") {
		const value = editor.getPaddingX();
		if (Number.isFinite(value)) return Math.max(0, Math.floor(value));
	}
	if (typeof editor.paddingX === "number" && Number.isFinite(editor.paddingX)) {
		return Math.max(0, Math.floor(editor.paddingX));
	}
	return fallback;
}

function getRegisteredAppActions(editor: InternalEditorShape): Iterable<string> | undefined {
	if (!(editor.actionHandlers instanceof Map)) return undefined;
	const actions: string[] = [];
	for (const key of editor.actionHandlers.keys()) {
		if (typeof key === "string") actions.push(key);
	}
	return actions;
}

function splitBracketedPaste(
	data: string,
	initiallyInPaste: boolean,
): { chunks: Array<{ text: string; isPaste: boolean }>; inPaste: boolean } {
	const chunks: Array<{ text: string; isPaste: boolean }> = [];
	let inPaste = initiallyInPaste;
	let cursor = 0;

	while (cursor < data.length) {
		if (inPaste) {
			const endIndex = data.indexOf(PASTE_END, cursor);
			if (endIndex === -1) {
				chunks.push({ text: data.slice(cursor), isPaste: true });
				cursor = data.length;
			} else {
				const sliceEnd = endIndex + PASTE_END.length;
				chunks.push({ text: data.slice(cursor, sliceEnd), isPaste: true });
				cursor = sliceEnd;
				inPaste = false;
			}
		} else {
			const startIndex = data.indexOf(PASTE_START, cursor);
			if (startIndex === -1) {
				chunks.push({ text: data.slice(cursor), isPaste: false });
				cursor = data.length;
			} else {
				if (startIndex > cursor) {
					chunks.push({ text: data.slice(cursor, startIndex), isPaste: false });
				}
				const searchFrom = startIndex + PASTE_START.length;
				const endIndex = data.indexOf(PASTE_END, searchFrom);
				if (endIndex === -1) {
					chunks.push({ text: data.slice(startIndex), isPaste: true });
					cursor = data.length;
					inPaste = true;
				} else {
					const sliceEnd = endIndex + PASTE_END.length;
					chunks.push({ text: data.slice(startIndex, sliceEnd), isPaste: true });
					cursor = sliceEnd;
					inPaste = false;
				}
			}
		}
	}

	return { chunks, inPaste };
}
