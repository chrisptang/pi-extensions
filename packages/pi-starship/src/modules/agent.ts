import { sanitizeTerminalText } from "@narumitw/pi-tui-kit/terminal-text";
import { defineModule } from "./types.js";

export const agentModule = defineModule({
	name: "agent",
	variables: ["symbol", "name"],
	defaults: {
		format: "[$symbol$name ]($style)",
		symbol: "@",
		style: "bold cyan",
		disabled: false,
	},
	values: ({ runtime }) => {
		const name = runtime.agentName?.trim();
		if (!name) return undefined;
		return { name: sanitizeTerminalText(name) };
	},
});
