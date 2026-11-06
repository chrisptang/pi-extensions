import { sliceByColumn, visibleWidth } from "@earendil-works/pi-tui";
import { sanitizeTerminalText } from "@narumitw/pi-tui-kit/terminal-text";
import { formatDuration } from "./speed.js";
import { defineModule } from "./types.js";

const MAX_UI_PROMPT_TITLE_CODE_POINTS = 256;
const MAX_UI_PROMPT_TITLE_WIDTH = 40;
const EMPTY_PROMPT_VALUES = { kind: "", title: "" } as const;

function boundUIPromptTitleLength(title: string): string {
	let end = 0;
	let ellipsisEnd = 0;
	let codePoints = 0;
	while (end < title.length && codePoints < MAX_UI_PROMPT_TITLE_CODE_POINTS) {
		const codePoint = title.codePointAt(end) ?? 0;
		end += codePoint > 0xffff ? 2 : 1;
		codePoints += 1;
		if (codePoints < MAX_UI_PROMPT_TITLE_CODE_POINTS) ellipsisEnd = end;
	}
	return end < title.length ? `${title.slice(0, ellipsisEnd)}…` : title;
}

function formatUIPromptTitle(title: string | undefined): string {
	const safeTitle = title ? sanitizeTerminalText(title).trim() : "";
	const boundedTitle = boundUIPromptTitleLength(safeTitle);
	if (visibleWidth(boundedTitle) <= MAX_UI_PROMPT_TITLE_WIDTH) return boundedTitle;
	return `${sliceByColumn(boundedTitle, 0, MAX_UI_PROMPT_TITLE_WIDTH - 1, true)}…`;
}

export const activityModule = defineModule({
	name: "activity",
	variables: ["symbol", "state", "tool", "count", "kind", "title", "text", "live"],
	defaults: {
		format: "[ $text ]($style)",
		symbol: "⚙️",
		style: "bold yellow",
		disabled: false,
	},
	styleVariables: ["style", "live_style"],
	resolveStyleVariables: ({ runtime, style }) => ({
		style,
		live_style: runtime.uiPrompt ? "yellow" : style,
	}),
	values: ({ runtime, symbol }) => {
		if (runtime.uiPrompt) {
			const title = formatUIPromptTitle(runtime.uiPrompt.title);
			const waiting = `waiting for ${runtime.uiPrompt.kind}${title ? ` · ${title}` : ""}`;
			return {
				state: "waiting",
				tool: "",
				count: "0",
				kind: runtime.uiPrompt.kind,
				title,
				text: `${symbol} ${waiting}`,
				live: waiting,
			};
		}

		if (runtime.compactionDurationSeconds !== undefined) {
			const compacting = `compacting ${formatDuration(runtime.compactionDurationSeconds)}`;
			return {
				state: "compacting",
				tool: "",
				count: "0",
				...EMPTY_PROMPT_VALUES,
				text: `${symbol} ${compacting}`,
				live: compacting,
			};
		}

		const active = [...runtime.activeTools.entries()];
		if (active.length > 0) {
			const [tool = "tool", count = 1] = active[0] ?? [];
			const suffix = count > 1 ? `×${count}` : "";
			const more = active.length > 1 ? `+${active.length - 1}` : "";
			return {
				state: "active",
				tool,
				count: `${count}`,
				...EMPTY_PROMPT_VALUES,
				text: `${symbol} ${tool}${suffix}${more}`,
				live: `running ${tool}${suffix}${more}`,
			};
		}
		if (runtime.isStreaming) {
			return {
				state: "thinking",
				tool: "",
				count: "0",
				...EMPTY_PROMPT_VALUES,
				text: `${symbol} thinking`,
				live: "thinking",
			};
		}
		if (runtime.lastCompletedTool) {
			return {
				state: "completed",
				tool: runtime.lastCompletedTool,
				count: "0",
				...EMPTY_PROMPT_VALUES,
				text: `${symbol} completed ${runtime.lastCompletedTool}`,
				live: "",
			};
		}
		return {
			state: "idle",
			tool: "",
			count: "0",
			...EMPTY_PROMPT_VALUES,
			text: `${symbol} idle`,
			live: "",
		};
	},
});
