import { isKeyRelease, isKittyProtocolActive } from "@earendil-works/pi-tui";
import { sanitizeTerminalText } from "@narumitw/pi-tui-kit/terminal-text";

export const ACCEPT_KEYBINDINGS = ["tui.input.tab", "tui.editor.cursorRight"] as const;
export const DISMISS_KEYBINDING = "app.interrupt" as const;

/**
 * Standard bindings that run ahead of tab / right-arrow ghost-text acceptance
 * when the editor is empty and autocomplete is closed.
 */
export const PRECEDING_EMPTY_EDITOR_BINDINGS = [
	"app.clipboard.pasteImage",
	"app.exit",
	"tui.editor.historyPrevious",
	"tui.editor.historyNext",
	"tui.input.copy",
	"tui.editor.undo",
	"tui.editor.jumpForward",
	"tui.editor.jumpBackward",
] as const;

export interface KeybindingMatcher {
	matches(data: string, keybinding: never): boolean;
	getKeys(keybinding: never): readonly string[];
}

export type TerminalKeyMode = "legacy" | "kitty";

export interface ClassifySuggestionKeyOptions {
	registeredAppActions?: Iterable<string>;
	isBlockedByEarlierListener?: (data: string) => boolean;
}

export type SuggestionKeyDecision = "accept" | "dismiss" | "clear-and-pass" | "pass";

const SPECIAL_KEY_CODES: Record<
	string,
	{ canonical: string; label: string; legacy?: string; kittyCode: number; csiSuffix?: string }
> = {
	tab: { canonical: "tab", label: "Tab", legacy: "\t", kittyCode: 9 },
	enter: { canonical: "enter", label: "Enter", legacy: "\r", kittyCode: 13 },
	return: { canonical: "enter", label: "Enter", legacy: "\r", kittyCode: 13 },
	escape: { canonical: "escape", label: "Esc", legacy: "\x1b", kittyCode: 27 },
	esc: { canonical: "escape", label: "Esc", legacy: "\x1b", kittyCode: 27 },
	space: { canonical: "space", label: "Space", legacy: " ", kittyCode: 32 },
	backspace: { canonical: "backspace", label: "Backspace", legacy: "\x7f", kittyCode: 127 },
	delete: { canonical: "delete", label: "Delete", legacy: "\x1b[3~", kittyCode: 3, csiSuffix: "~" },
	insert: { canonical: "insert", label: "Insert", legacy: "\x1b[2~", kittyCode: 2, csiSuffix: "~" },
	up: { canonical: "up", label: "↑", legacy: "\x1b[A", kittyCode: 1, csiSuffix: "A" },
	down: { canonical: "down", label: "↓", legacy: "\x1b[B", kittyCode: 1, csiSuffix: "B" },
	right: { canonical: "right", label: "→", legacy: "\x1b[C", kittyCode: 1, csiSuffix: "C" },
	left: { canonical: "left", label: "←", legacy: "\x1b[D", kittyCode: 1, csiSuffix: "D" },
	home: { canonical: "home", label: "Home", legacy: "\x1b[H", kittyCode: 1, csiSuffix: "H" },
	end: { canonical: "end", label: "End", legacy: "\x1b[F", kittyCode: 1, csiSuffix: "F" },
	pageup: { canonical: "pageUp", label: "PgUp", legacy: "\x1b[5~", kittyCode: 5, csiSuffix: "~" },
	pagedown: {
		canonical: "pageDown",
		label: "PgDn",
		legacy: "\x1b[6~",
		kittyCode: 6,
		csiSuffix: "~",
	},
	f1: { canonical: "f1", label: "F1", legacy: "\x1bOP", kittyCode: 1, csiSuffix: "P" },
	f2: { canonical: "f2", label: "F2", legacy: "\x1bOQ", kittyCode: 1, csiSuffix: "Q" },
	f3: { canonical: "f3", label: "F3", legacy: "\x1bOR", kittyCode: 1, csiSuffix: "R" },
	f4: { canonical: "f4", label: "F4", legacy: "\x1bOS", kittyCode: 1, csiSuffix: "S" },
	f5: { canonical: "f5", label: "F5", legacy: "\x1b[15~", kittyCode: 15, csiSuffix: "~" },
	f6: { canonical: "f6", label: "F6", legacy: "\x1b[17~", kittyCode: 17, csiSuffix: "~" },
	f7: { canonical: "f7", label: "F7", legacy: "\x1b[18~", kittyCode: 18, csiSuffix: "~" },
	f8: { canonical: "f8", label: "F8", legacy: "\x1b[19~", kittyCode: 19, csiSuffix: "~" },
	f9: { canonical: "f9", label: "F9", legacy: "\x1b[20~", kittyCode: 20, csiSuffix: "~" },
	f10: { canonical: "f10", label: "F10", legacy: "\x1b[21~", kittyCode: 21, csiSuffix: "~" },
	f11: { canonical: "f11", label: "F11", legacy: "\x1b[23~", kittyCode: 23, csiSuffix: "~" },
	f12: { canonical: "f12", label: "F12", legacy: "\x1b[24~", kittyCode: 24, csiSuffix: "~" },
};

const MODIFIER_ORDER = ["ctrl", "alt", "shift", "super"] as const;
type Modifier = (typeof MODIFIER_ORDER)[number];

const MODIFIER_BITS: Record<Modifier, number> = {
	shift: 1,
	alt: 2,
	ctrl: 4,
	super: 8,
};

const SYMBOL_KEY_RE = /^[`\-=[\]\\;',./!@#$%^&*()_+|~{}:<>?]$/u;
const LEGACY_CTRL_SYMBOLS: Record<string, string> = {
	"[": "\x1b",
	"\\": "\x1c",
	"]": "\x1d",
	"^": "\x1e",
	_: "\x1f",
	"-": "\x1f",
	"@": "\x00",
};

interface ParsedKeyDescriptor {
	canonical: string;
	displayLabel: string;
	modifiers: Set<Modifier>;
	base: string;
}

function matchesBinding(keybindings: KeybindingMatcher, data: string, binding: string): boolean {
	return keybindings.matches(data, binding as never);
}

function getBindingKeys(keybindings: KeybindingMatcher, binding: string): readonly string[] {
	return keybindings.getKeys(binding as never);
}

function collectPrecedingBindings(registeredAppActions?: Iterable<string>): string[] {
	const result = new Set<string>(PRECEDING_EMPTY_EDITOR_BINDINGS);
	if (registeredAppActions) {
		for (const action of registeredAppActions) {
			if (action !== DISMISS_KEYBINDING && action !== "app.exit") {
				result.add(action);
			}
		}
	}
	return [...result];
}

/**
 * Decide how a raw terminal sequence should interact with an active empty-editor suggestion.
 *
 * Caller must already exclude bracketed pastes, jump mode, non-empty editor drafts,
 * open autocomplete pickers, and extension-registered shortcuts.
 */
export function classifySuggestionInput(
	data: string,
	keybindings: KeybindingMatcher,
	options: ClassifySuggestionKeyOptions = {},
): SuggestionKeyDecision {
	if (!data || isKeyRelease(data)) return "pass";

	for (const binding of collectPrecedingBindings(options.registeredAppActions)) {
		if (!matchesBinding(keybindings, data, binding)) continue;
		return binding === "app.clear" ? "clear-and-pass" : "pass";
	}

	if (
		matchesBinding(keybindings, data, "tui.input.tab") ||
		matchesBinding(keybindings, data, "tui.editor.cursorRight")
	) {
		return "accept";
	}

	if (matchesBinding(keybindings, data, DISMISS_KEYBINDING)) {
		return "dismiss";
	}

	return "pass";
}

export interface ResolveAcceptHintOptions extends ClassifySuggestionKeyOptions {
	terminalMode?: TerminalKeyMode;
}

/**
 * Build the short inline accept hint (for example `Tab / →`) using only configured
 * candidates that can actually match input and are not shadowed by earlier handlers
 * in the active terminal mode.
 */
export function resolveAcceptHint(
	keybindings: KeybindingMatcher,
	options: ResolveAcceptHintOptions = {},
): string {
	const mode: TerminalKeyMode =
		options.terminalMode ?? (isKittyProtocolActive() ? "kitty" : "legacy");
	const labels: string[] = [];
	const seenCanonical = new Set<string>();

	for (const binding of ACCEPT_KEYBINDINGS) {
		for (const candidate of getBindingKeys(keybindings, binding)) {
			const parsed = parseKeyDescriptor(candidate);
			if (!parsed) continue;
			const probe = encodeKeyProbe(parsed, mode);
			if (!probe) continue;
			if (options.isBlockedByEarlierListener?.(probe)) continue;
			if (!matchesBinding(keybindings, probe, binding)) continue;
			if (classifySuggestionInput(probe, keybindings, options) !== "accept") continue;
			if (!seenCanonical.has(parsed.canonical)) {
				seenCanonical.add(parsed.canonical);
				labels.push(parsed.displayLabel);
			}
			break;
		}
	}

	return labels.join(" / ");
}

/** Encode a parsed key descriptor into its canonical wire sequence for probing reachability. */
export function encodeKeyProbe(
	descriptor: ParsedKeyDescriptor,
	mode: TerminalKeyMode,
): string | undefined {
	const { modifiers, base } = descriptor;
	const special = SPECIAL_KEY_CODES[base];
	const modValue = 1 + [...modifiers].reduce((mask, modifier) => mask | MODIFIER_BITS[modifier], 0);

	if (mode === "kitty") {
		if (special?.csiSuffix) {
			return modValue === 1
				? special.csiSuffix === "~"
					? `\x1b[${special.kittyCode}~`
					: `\x1b[${special.csiSuffix}`
				: `\x1b[${special.kittyCode};${modValue}${special.csiSuffix}`;
		}
		const codePoint = special ? special.kittyCode : base.codePointAt(0);
		if (codePoint === undefined) return undefined;
		return modValue === 1 ? `\x1b[${codePoint}u` : `\x1b[${codePoint};${modValue}u`;
	}

	// Legacy terminal encodings cannot transmit the Super modifier or arbitrary multi-modifier ASCII.
	if (modifiers.has("super")) return undefined;

	if (special) {
		if (modValue === 1) return special.legacy;
		if (special.canonical === "tab" && modifiers.size === 1 && modifiers.has("shift")) {
			return "\x1b[Z";
		}
		if (special.canonical === "enter" && modifiers.size === 1 && modifiers.has("alt")) {
			return "\x1b\r";
		}
		if (special.canonical === "escape" && modifiers.size === 1 && modifiers.has("alt")) {
			return "\x1b\x1b";
		}
		if (special.canonical === "backspace" && modifiers.size === 1 && modifiers.has("alt")) {
			return "\x1b\x7f";
		}
		if (special.csiSuffix) {
			return `\x1b[${special.kittyCode};${modValue}${special.csiSuffix}`;
		}
		return undefined;
	}

	if (/^[a-z]$/u.test(base)) {
		if (modifiers.size === 0) return base;
		if (modifiers.has("shift") && modifiers.has("ctrl")) return undefined;
		let output = base;
		if (modifiers.has("ctrl")) {
			output = String.fromCharCode(base.charCodeAt(0) - 96);
		} else if (modifiers.has("shift")) {
			output = base.toUpperCase();
		}
		return modifiers.has("alt") ? `\x1b${output}` : output;
	}

	if (/^[0-9]$/u.test(base) || SYMBOL_KEY_RE.test(base)) {
		if (modifiers.has("shift")) return undefined;
		if (modifiers.has("ctrl")) {
			const mapped = LEGACY_CTRL_SYMBOLS[base];
			if (!mapped) return undefined;
			return modifiers.has("alt") ? `\x1b${mapped}` : mapped;
		}
		return modifiers.has("alt") ? `\x1b${base}` : base;
	}

	return undefined;
}

/** Parse and normalize a Pi keybinding specifier string, rejecting malformed input. */
export function parseKeyDescriptor(raw: string): ParsedKeyDescriptor | undefined {
	if (typeof raw !== "string") return undefined;
	const cleaned = raw.trim();
	if (!cleaned || /[\s\p{Cc}]/u.test(cleaned)) return undefined;

	// Allow trailing literal "+" such as "ctrl++".
	const parts = cleaned.endsWith("++")
		? [...cleaned.slice(0, -2).split("+"), "+"]
		: cleaned === "+"
			? ["+"]
			: cleaned.split("+");
	if (parts.length === 0 || parts.some((part) => part.length === 0)) return undefined;

	const rawBase = parts[parts.length - 1]?.toLowerCase() ?? "";
	const modifiers = new Set<Modifier>();
	for (let index = 0; index < parts.length - 1; index += 1) {
		const token = parts[index]?.toLowerCase() ?? "";
		if (token !== "ctrl" && token !== "alt" && token !== "shift" && token !== "super") {
			return undefined;
		}
		if (modifiers.has(token)) return undefined;
		modifiers.add(token);
	}

	const special = SPECIAL_KEY_CODES[rawBase];
	let canonicalBase: string;
	let displayBase: string;
	if (special) {
		canonicalBase = special.canonical;
		displayBase = special.label;
	} else if (/^[a-z0-9]$/u.test(rawBase) || SYMBOL_KEY_RE.test(rawBase)) {
		canonicalBase = rawBase;
		displayBase = rawBase;
	} else {
		return undefined;
	}

	const orderedModifiers = MODIFIER_ORDER.filter((modifier) => modifiers.has(modifier));
	const canonical = [...orderedModifiers, canonicalBase].join("+");
	const displayLabel = sanitizeTerminalText(
		orderedModifiers.length > 0 ? `${orderedModifiers.join("+")}+${displayBase}` : displayBase,
	);
	return { canonical, displayLabel, modifiers, base: rawBase };
}
