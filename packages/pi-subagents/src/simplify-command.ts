import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export function registerSimplifyCommand(pi: ExtensionAPI): void {
	pi.registerCommand("simplify", {
		description: "Simplify what you describe, or use the current conversation",
		handler: async (args, ctx) => {
			if (ctx.mode !== "tui" && ctx.mode !== "rpc") {
				throw new Error("/simplify requires a TUI or RPC session.");
			}
			if (!ctx.isIdle()) {
				ctx.ui.notify("Wait for the current agent turn to finish before /simplify.", "warning");
				return;
			}
			pi.sendUserMessage(
				args.trim()
					? `Simplify according to this request:\n\n${args}`
					: "Simplify what we have been discussing. If the target is unclear, ask what to simplify.",
			);
		},
	});
}
