import { stripTerminalSequences } from "@earendil-works/pi-tui";

const BIDI_CONTROLS = /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu;

export function sanitizeSingleLine(text: string): string {
	return [
		...stripTerminalSequences(text)
			.replace(BIDI_CONTROLS, "")
			.replace(/[\r\n\t]/gu, " "),
	]
		.filter((character) => {
			const code = character.charCodeAt(0);
			return code > 31 && (code < 127 || code > 159);
		})
		.join("")
		.replace(/ +/gu, " ")
		.trim();
}

export function sanitizeMultiline(text: string): string {
	return [...stripTerminalSequences(text).replace(BIDI_CONTROLS, "").replace(/\r\n?/gu, "\n")]
		.map((character) => {
			if (character === "\n") return character;
			if (character === "\t") return "   ";
			const code = character.charCodeAt(0);
			if (code <= 31 || (code >= 127 && code <= 159)) return "";
			return character;
		})
		.join("");
}
