import type { Theme } from "@earendil-works/pi-coding-agent";
import {
	type Component,
	isKeyRelease,
	Key,
	Markdown,
	type MarkdownTheme,
	matchesKey,
	type TUI,
	truncateToWidth,
	visibleWidth,
	wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import { sanitizeMultiline, sanitizeSingleLine } from "./text.js";

export const BTW_WIDGET_KEY = "btw";

const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"] as const;
const SPINNER_INTERVAL_MS = 80;
const DEFAULT_COLLAPSED_MAX_LINES = 10;
const MIN_COLLAPSED_LINES = 2;
const RESERVED_CHROME_ROWS = 9;
const BRACKETED_PASTE_START = "\u001b[200~";
const BRACKETED_PASTE_END = "\u001b[201~";

export type BtwCardStatus = "loading" | "streaming" | "done" | "error";

export interface BtwCardState {
	question: string;
	status: BtwCardStatus;
	loadingLabel: string;
	answer: string;
	error?: string;
}

export interface BtwInlineCardOptions {
	collapsedMaxLines?: number;
	spinnerIntervalMs?: number;
}

// Intentionally omits the standard borderMuted top divider so the card matches the
// left-accent-bar inline style directly above Pi's editor border; Pi's widget container
// already supplies a leading blank spacer line.
export class BtwInlineCardComponent implements Component {
	private state: BtwCardState;
	private expanded = false;
	private scrollOffset = 0;
	private spinnerIndex = 0;
	private spinnerTimer: ReturnType<typeof setInterval> | undefined;
	private disposed = false;
	private lastTotalBodyLines = 0;
	private lastMaxCollapsedLines: number;
	private lastMaxExpandedLines: number;
	private markdown: Markdown | undefined;
	private markdownSource = "";
	private readonly collapsedMaxLines: number;
	private readonly spinnerIntervalMs: number;

	constructor(
		private readonly tui: TUI,
		private readonly theme: Theme,
		initialState: BtwCardState,
		options: BtwInlineCardOptions = {},
	) {
		this.state = { ...initialState };
		this.collapsedMaxLines = options.collapsedMaxLines ?? DEFAULT_COLLAPSED_MAX_LINES;
		this.spinnerIntervalMs = options.spinnerIntervalMs ?? SPINNER_INTERVAL_MS;
		this.lastMaxCollapsedLines = this.collapsedMaxLines;
		this.lastMaxExpandedLines = this.collapsedMaxLines;
		this.syncSpinner();
	}

	get status(): BtwCardStatus {
		return this.state.status;
	}

	get isExpanded(): boolean {
		return this.expanded;
	}

	isActive(): boolean {
		return this.state.status === "loading" || this.state.status === "streaming";
	}

	canToggleExpand(): boolean {
		return this.lastTotalBodyLines > this.lastMaxCollapsedLines;
	}

	isScrollable(): boolean {
		return this.expanded && this.lastTotalBodyLines > this.lastMaxExpandedLines;
	}

	update(patch: Partial<BtwCardState>): void {
		if (this.disposed) return;
		this.state = { ...this.state, ...patch };
		if (patch.answer !== undefined) {
			this.syncMarkdown(patch.answer);
		}
		this.syncSpinner();
		this.tui.requestRender();
	}

	toggleExpanded(): boolean {
		if (!this.canToggleExpand()) return false;
		this.expanded = !this.expanded;
		this.scrollOffset = 0;
		this.tui.requestRender();
		return true;
	}

	scrollBy(delta: number): boolean {
		if (!this.isScrollable()) return false;
		const maxOffset = Math.max(0, this.lastTotalBodyLines - this.lastMaxExpandedLines);
		const next = Math.max(0, Math.min(maxOffset, this.scrollOffset + delta));
		if (next === this.scrollOffset) return false;
		this.scrollOffset = next;
		this.tui.requestRender();
		return true;
	}

	pageSize(): number {
		return Math.max(1, this.lastMaxExpandedLines - 1);
	}

	invalidate(): void {
		this.markdown?.invalidate();
	}

	dispose(): void {
		if (this.disposed) return;
		this.disposed = true;
		this.stopSpinner();
	}

	render(width: number): string[] {
		if (width <= 0) return [];

		const compact = width < 8;
		const bar = this.theme.fg("warning", "│");
		const headerPrefix = compact ? `${bar} ` : ` ${bar} `;
		const blankBar = compact ? bar : ` ${bar}`;
		const bodyPrefix = compact ? `${bar} ` : ` ${bar}   `;
		const footerPrefix = compact ? `${bar} ` : ` ${bar} `;

		const headerPrefixWidth = visibleWidth(headerPrefix);
		const bodyPrefixWidth = visibleWidth(bodyPrefix);
		const footerPrefixWidth = visibleWidth(footerPrefix);

		const headerContentWidth = Math.max(1, width - headerPrefixWidth);
		const bodyContentWidth = Math.max(1, width - bodyPrefixWidth);
		const footerContentWidth = Math.max(1, width - footerPrefixWidth);

		const lines: string[] = [];

		// Header: │ /btw <question>
		const cleanQuestion = sanitizeSingleLine(this.state.question);
		const badge = this.theme.bold(this.theme.fg("warning", "/btw"));
		const questionStyled = cleanQuestion
			? this.theme.bold(this.theme.fg("text", cleanQuestion))
			: "";
		const headerRaw = questionStyled ? `${badge} ${questionStyled}` : badge;
		if (this.expanded && visibleWidth(headerRaw) > headerContentWidth) {
			for (const wrapped of wrapTextWithAnsi(headerRaw, headerContentWidth)) {
				lines.push(truncateToWidth(`${headerPrefix}${wrapped}`, width, ""));
			}
		} else {
			lines.push(
				truncateToWidth(
					`${headerPrefix}${truncateToWidth(headerRaw, headerContentWidth, "…")}`,
					width,
					"",
				),
			);
		}

		lines.push(truncateToWidth(blankBar, width, ""));

		// Compute height limits from current terminal rows
		const rows = Math.max(12, this.tui.terminal?.rows ?? 24);
		const maxCollapsedLines = Math.max(
			MIN_COLLAPSED_LINES,
			Math.min(this.collapsedMaxLines, Math.floor((rows - 8) * 0.45)),
		);
		const maxExpandedLines = Math.max(maxCollapsedLines, rows - RESERVED_CHROME_ROWS);
		this.lastMaxCollapsedLines = maxCollapsedLines;
		this.lastMaxExpandedLines = maxExpandedLines;

		// Body
		const bodyLines = this.renderBodyLines(bodyContentWidth);
		this.lastTotalBodyLines = bodyLines.length;
		if (bodyLines.length <= maxCollapsedLines) {
			this.expanded = false;
			this.scrollOffset = 0;
		}

		const isTruncated = !this.expanded && bodyLines.length > maxCollapsedLines;
		const isScrollable = this.expanded && bodyLines.length > maxExpandedLines;
		let visibleBody: string[];
		if (isTruncated) {
			visibleBody = bodyLines.slice(0, maxCollapsedLines);
		} else if (isScrollable) {
			const maxOffset = Math.max(0, bodyLines.length - maxExpandedLines);
			if (this.scrollOffset > maxOffset) this.scrollOffset = maxOffset;
			visibleBody = bodyLines.slice(this.scrollOffset, this.scrollOffset + maxExpandedLines);
		} else {
			this.scrollOffset = 0;
			visibleBody = bodyLines;
		}

		for (const line of visibleBody) {
			lines.push(truncateToWidth(`${bodyPrefix}${line}`, width, ""));
		}

		// Footer
		const footer = this.renderFooter(
			footerContentWidth,
			isTruncated,
			isScrollable,
			bodyLines.length,
			visibleBody.length,
		);
		lines.push(truncateToWidth(`${footerPrefix}${footer}`, width, ""));

		return lines;
	}

	private renderBodyLines(contentWidth: number): string[] {
		if (this.state.status === "loading") {
			const spinner = this.theme.fg("warning", SPINNER_FRAMES[this.spinnerIndex] ?? "⠋");
			const label = this.theme.fg("muted", sanitizeSingleLine(this.state.loadingLabel));
			return [truncateToWidth(`${spinner} ${label}`, contentWidth, "…")];
		}

		if (this.state.status === "error") {
			const message = sanitizeMultiline(this.state.error || "Unknown error");
			const wrapped = wrapTextWithAnsi(this.theme.fg("error", `Error: ${message}`), contentWidth);
			return wrapped.length > 0 ? wrapped : [this.theme.fg("error", "Error")];
		}

		this.syncMarkdown(this.state.answer);
		const rendered = this.markdown ? this.markdown.render(contentWidth) : [];
		const trimmed = trimOuterBlankLines(rendered);
		if (trimmed.length > 0) return trimmed;
		return [this.theme.fg("muted", "No response received.")];
	}

	private renderFooter(
		contentWidth: number,
		isTruncated: boolean,
		isScrollable: boolean,
		totalLines: number,
		visibleCount: number,
	): string {
		const spinner = this.theme.fg("warning", SPINNER_FRAMES[this.spinnerIndex] ?? "⠋");
		if (this.state.status === "loading") {
			return pickFooterText(contentWidth, [
				this.theme.fg("muted", "Esc to cancel"),
				this.theme.fg("muted", "Esc"),
			]);
		}

		if (this.state.status === "streaming") {
			if (isTruncated) {
				return pickFooterText(contentWidth, [
					`${spinner} ${this.theme.fg("muted", "... (truncated) - Tab to expand · Esc to cancel")}`,
					`${spinner} ${this.theme.fg("muted", "Tab expand · Esc cancel")}`,
					`${spinner} ${this.theme.fg("muted", "Esc")}`,
				]);
			}
			if (isScrollable) {
				const start = this.scrollOffset + 1;
				const end = Math.min(totalLines, this.scrollOffset + visibleCount);
				return pickFooterText(contentWidth, [
					`${spinner} ${this.theme.fg("muted", `↑/↓ scroll (${start}-${end}/${totalLines}) · Tab to collapse · Esc to cancel`)}`,
					`${spinner} ${this.theme.fg("muted", "↑/↓ · Tab collapse · Esc cancel")}`,
					`${spinner} ${this.theme.fg("muted", "Esc")}`,
				]);
			}
			if (this.expanded && this.canToggleExpand()) {
				return pickFooterText(contentWidth, [
					`${spinner} ${this.theme.fg("muted", "Answering… · Tab to collapse · Esc to cancel")}`,
					`${spinner} ${this.theme.fg("muted", "Tab collapse · Esc cancel")}`,
					`${spinner} ${this.theme.fg("muted", "Esc")}`,
				]);
			}
			return pickFooterText(contentWidth, [
				`${spinner} ${this.theme.fg("muted", "Answering… · Esc to cancel")}`,
				`${spinner} ${this.theme.fg("muted", "Esc cancel")}`,
			]);
		}

		// Done or error
		if (isTruncated) {
			return pickFooterText(contentWidth, [
				this.theme.fg("muted", "... (truncated) - Tab to expand · Enter/Esc to dismiss"),
				this.theme.fg("muted", "Tab to expand · Enter/Esc to dismiss"),
				this.theme.fg("muted", "Tab · Enter/Esc"),
			]);
		}
		if (isScrollable) {
			const start = this.scrollOffset + 1;
			const end = Math.min(totalLines, this.scrollOffset + visibleCount);
			return pickFooterText(contentWidth, [
				this.theme.fg(
					"muted",
					`↑/↓ scroll (${start}-${end}/${totalLines}) · Tab to collapse · Enter/Esc to dismiss`,
				),
				this.theme.fg("muted", "↑/↓ · Tab collapse · Enter/Esc"),
				this.theme.fg("muted", "Tab · Enter/Esc"),
			]);
		}
		if (this.expanded && this.canToggleExpand()) {
			return pickFooterText(contentWidth, [
				this.theme.fg("muted", "Tab to collapse · Enter/Esc to dismiss"),
				this.theme.fg("muted", "Tab · Enter/Esc"),
			]);
		}
		return pickFooterText(contentWidth, [
			this.theme.fg("muted", "Enter/Esc to dismiss"),
			this.theme.fg("muted", "Enter/Esc"),
		]);
	}

	private syncMarkdown(rawAnswer: string): void {
		const sanitized = sanitizeMultiline(rawAnswer);
		if (this.markdown && this.markdownSource === sanitized) return;
		this.markdownSource = sanitized;
		if (!this.markdown) {
			this.markdown = new Markdown(sanitized, 0, 0, createMarkdownTheme(this.theme));
		} else {
			this.markdown.setText(sanitized);
		}
	}

	private syncSpinner(): void {
		if (this.disposed) {
			this.stopSpinner();
			return;
		}
		const needsSpinner = this.state.status === "loading" || this.state.status === "streaming";
		if (needsSpinner && !this.spinnerTimer) {
			this.spinnerTimer = setInterval(() => {
				if (this.disposed) {
					this.stopSpinner();
					return;
				}
				this.spinnerIndex = (this.spinnerIndex + 1) % SPINNER_FRAMES.length;
				this.tui.requestRender();
			}, this.spinnerIntervalMs);
			this.spinnerTimer.unref?.();
		} else if (!needsSpinner && this.spinnerTimer) {
			this.stopSpinner();
		}
	}

	private stopSpinner(): void {
		if (!this.spinnerTimer) return;
		clearInterval(this.spinnerTimer);
		this.spinnerTimer = undefined;
	}
}

export interface BtwInputFilterOptions {
	getCard: () => BtwInlineCardComponent | undefined;
	getEditorText: () => string;
	isOverlayOpen: () => boolean;
	isExpectedFocus: () => boolean;
	onCancel: () => void;
	onDismiss: () => void;
}

export function createBtwInputHandler(
	options: BtwInputFilterOptions,
): (data: string) => { consume?: boolean; data?: string } | undefined {
	let inBracketedPaste = false;
	return (data: string) => {
		const wasInPaste = inBracketedPaste;
		const startsPaste = data.includes(BRACKETED_PASTE_START);
		if (startsPaste) inBracketedPaste = true;
		if (inBracketedPaste && data.includes(BRACKETED_PASTE_END)) {
			inBracketedPaste = false;
		}
		if (wasInPaste || startsPaste || isKeyRelease(data)) return undefined;

		const card = options.getCard();
		if (!card) return undefined;
		if (options.isOverlayOpen() || !options.isExpectedFocus()) return undefined;

		let editorText = "";
		try {
			editorText = options.getEditorText();
		} catch {
			return undefined;
		}
		if (editorText.length > 0) return undefined;

		if (card.isActive()) {
			if (matchesKey(data, Key.escape) || matchesKey(data, Key.ctrl("c"))) {
				options.onCancel();
				return { consume: true };
			}
			if (matchesKey(data, Key.tab) && card.canToggleExpand()) {
				card.toggleExpanded();
				return { consume: true };
			}
			if (handleScrollKey(data, card)) return { consume: true };
			return undefined;
		}

		if (matchesKey(data, Key.tab) && card.canToggleExpand()) {
			card.toggleExpanded();
			return { consume: true };
		}
		if (matchesKey(data, Key.enter) || matchesKey(data, Key.escape)) {
			options.onDismiss();
			return { consume: true };
		}
		if (handleScrollKey(data, card)) return { consume: true };
		return undefined;
	};
}

function handleScrollKey(data: string, card: BtwInlineCardComponent): boolean {
	if (!card.isScrollable()) return false;
	if (matchesKey(data, Key.up)) return card.scrollBy(-1) || true;
	if (matchesKey(data, Key.down)) return card.scrollBy(1) || true;
	if (matchesKey(data, Key.pageUp)) return card.scrollBy(-card.pageSize()) || true;
	if (matchesKey(data, Key.pageDown)) return card.scrollBy(card.pageSize()) || true;
	return false;
}

function createMarkdownTheme(theme: Theme): MarkdownTheme {
	return {
		heading: (text) => theme.fg("mdHeading", text),
		link: (text) => theme.fg("mdLink", text),
		linkUrl: (text) => theme.fg("mdLinkUrl", text),
		code: (text) => theme.fg("mdCode", text),
		codeBlock: (text) => theme.fg("mdCodeBlock", text),
		codeBlockBorder: (text) => theme.fg("mdCodeBlockBorder", text),
		quote: (text) => theme.fg("mdQuote", text),
		quoteBorder: (text) => theme.fg("mdQuoteBorder", text),
		hr: (text) => theme.fg("mdHr", text),
		listBullet: (text) => theme.fg("mdListBullet", text),
		bold: (text) => theme.bold(text),
		italic: (text) => theme.italic(text),
		underline: (text) => theme.underline(text),
		strikethrough: (text) => theme.strikethrough(text),
		highlightCode: (code) => code.split("\n").map((line) => theme.fg("mdCodeBlock", line)),
	};
}

function trimOuterBlankLines(lines: readonly string[]): string[] {
	let start = 0;
	let end = lines.length;
	while (start < end && isVisuallyBlank(lines[start] ?? "")) start += 1;
	while (end > start && isVisuallyBlank(lines[end - 1] ?? "")) end -= 1;
	return lines.slice(start, end);
}

function isVisuallyBlank(line: string): boolean {
	return visibleWidth(line.trim()) === 0;
}

function pickFooterText(maxWidth: number, candidates: readonly string[]): string {
	for (const candidate of candidates) {
		if (visibleWidth(candidate) <= maxWidth) return candidate;
	}
	return truncateToWidth(candidates.at(-1) ?? "", maxWidth, "");
}
