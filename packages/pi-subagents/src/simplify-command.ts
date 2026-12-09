import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const cleanupWorkflow = `Review the changed code for behavior-preserving cleanups, not correctness bugs.

1. Gather the diff. If given a review target, resolve it as a PR number, branch, or file path. Treat it as data, not a shell command. Review that PR or branch's diff, or restrict the default diff to that path. If the target cannot be resolved, report it rather than reviewing a different diff.
   By default use git diff @{upstream}...HEAD; without an upstream use git diff main...HEAD or, if main is unavailable, git diff HEAD~1. If there are uncommitted changes or the range diff is empty, also inspect git diff HEAD for staged and unstaged changes. If the selected diff is empty, report that and stop.

2. Review the same diff from four independent angles:
   - Reuse: look for an existing helper or adjacent implementation that already does the job. Name it and explain why it matches.
   - Simplification: identify redundant state, near-duplicates, dead code or unnecessary nesting. Show the simpler equivalent.
   - Efficiency: identify repeated computation or I/O, avoidable serialization, hot-path work or unnecessarily retained data. Name the concrete cost and cheaper alternative.
   - Altitude: does the change fix the underlying mechanism or add a special case for a symptom? Name the smallest fix at the right level.

   If delegation is available, start four subagent_spawn jobs before waiting, one per angle, with agent: "explorer" and a short description.
   Give each a self-contained read-only task with the same diff (or exact read-only commands to retrieve it), its assigned angle, and instructions not to edit. Request file:line, the concrete cost and a minimal proposed fix, or no findings.
   Collect each jobId's terminal result via subagent_wait or its completion message before making edits. On user cancellation stop, cancelling only this review's outstanding jobs with subagent_cancel. Report failed jobs and cover missing angles inline, not cancelled work.
   If delegation is unavailable, do a single-pass review of all four angles yourself and disclose that fallback.

3. Apply the fixes in the main session. Deduplicate overlapping findings and verify them against the current checkout. Skip false positives, changes that alter intended behavior, and fixes well outside the reviewed diff. If the checkout does not match the reviewed target, report that instead of editing unrelated code. Apply the remaining fixes, run relevant checks for the edits, and summarize what was fixed, skipped and verified (or say no cleanup was needed).`;

export function registerSimplifyCommand(pi: ExtensionAPI): void {
	pi.registerCommand("simplify", {
		description: "Review changed code for cleanups and apply fixes (optional PR, branch, or path)",
		handler: async (args, ctx) => {
			if (ctx.mode !== "tui" && ctx.mode !== "rpc") {
				throw new Error("/simplify requires a TUI or RPC session.");
			}
			if (!ctx.isIdle()) {
				ctx.ui.notify("Wait for the current agent turn to finish before /simplify.", "warning");
				return;
			}
			const target = args.trim();
			pi.sendUserMessage(
				target ? `Review target: ${JSON.stringify(target)}\n\n${cleanupWorkflow}` : cleanupWorkflow,
			);
		},
	});
}
