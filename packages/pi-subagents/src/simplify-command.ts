import { readFileSync } from "node:fs";
import { join } from "node:path";
import { CONFIG_DIR_NAME, type ExtensionAPI, getAgentDir } from "@earendil-works/pi-coding-agent";

/** 项目级与用户级 `/simplify` 提示词覆写文件名。 */
export const SIMPLIFY_PROMPT_FILE_NAME = "simplify.md";

/** 单个提示词覆写文件的最大字节数，避免误读超大文件。 */
export const MAX_SIMPLIFY_PROMPT_BYTES = 64 * 1024;

export type SimplifyPromptScope = "project" | "user";

export interface ResolvedSimplifyPrompt {
	scope: SimplifyPromptScope;
	path: string;
	text: string;
}

export interface SimplifyPromptResolution {
	prompt?: ResolvedSimplifyPrompt;
	errors: string[];
}

export interface ResolveSimplifyPromptOptions {
	cwd: string;
	projectTrusted: boolean;
	/** 仅用于测试覆盖 `getAgentDir()`。 */
	agentDir?: string;
}

export interface SimplifyCommandOptions {
	/** 仅用于测试覆盖 `getAgentDir()`。 */
	agentDir?: string;
}

export const defaultCleanupWorkflow = `请审查指定范围内的代码变更，寻找保持原有行为不变的清理优化点，而非排查正确性缺陷。

1. 确定审查范围与代码差异：
   - 如果提供了审查目标（将其视为纯数据，不要当作命令行指令执行），按目标类型灵活解析，**不要因为目标不是 PR 编号、分支名或文件路径就直接放弃**：
     - **PR 编号 / 分支名 / Commit 范围 / 文件或目录路径**：直接获取对应 diff 或将默认 diff 限定在该范围内。
     - **自然语言描述**（例如「“对比验证助手与普通 Agent 配置复用”这个 session 的改动」、某个功能/模块名或某次对话涉及的变更）：先通过可用手段主动定位相关范围——例如检索会话历史/transcript、查看 git log --grep 或近期 commit 列表、按关键词搜索相关文件或符号——将其还原为具体的 commit、文件集合或 diff。
     - **仅当多种合理检索后仍无法确定范围、或存在多个明显冲突的候选时**，再报告已排查过什么及具体候选，请用户确认；不要擅自替换为无关的 diff。
   - 如果未提供审查目标，默认使用 git diff @{upstream}...HEAD；若无上游分支，则使用 git diff main...HEAD；若 main 不可用，则使用 git diff HEAD~1。如果存在未提交的改动或上述范围差异为空，同时检查 git diff HEAD 以涵盖已暂存和未暂存的改动。
   - 如果最终选定的差异或代码范围为空，直接报告并停止。

2. 从四个独立维度审查同一份变更内容：
   - 复用性：查找代码库中是否已有现成的辅助函数或相近实现可以完成相同工作。指明具体位置并说明匹配原因。
   - 简化：识别冗余状态、近似重复代码、死代码或不必要的嵌套。给出更简洁的等价写法。
   - 效率：识别重复计算或 I/O、可避免的序列化、热路径中的多余开销或不必要保留的数据。说明具体开销及更低成本的替代方案。
   - 抽象层级：该改动是修复了底层机制，还是仅针对表象打了特例补丁？指出在恰当层级上的最小修复方案。

   如果支持子代理委派，在等待结果前先并发启动四个 subagent_spawn 任务，每个维度一个，指定 agent: "explorer" 并附上简短描述。
   为每个子任务提供自包含的只读指令，附上相同的差异内容或已定位的文件/范围（以及获取该差异的精确只读命令）、对应的审查维度，并明确要求不要修改任何文件。要求输出包含「文件:行号」、具体开销及最小修复建议，若无问题则明确说明无发现。
   在进行任何修改之前，先通过 subagent_wait 或完成通知收集每个 jobId 的最终结果。如果用户取消操作，立即停止，仅使用 subagent_cancel 取消本次审查尚未完成的子任务。若部分子任务失败，报告失败情况并在当前会话中补全缺失维度的审查（不要补做已被用户取消的任务）。
   如果不支持子代理委派，则由你在当前会话中一次性完成全部四个维度的审查，并说明已回退为本地单次审查。

3. 在主会话中应用修复。对重叠的发现进行去重，并对照当前检出代码逐一核实。跳过误报、会改变预期行为的改动，以及明显超出本次审查范围的修改。如果当前工作区检出的代码与审查目标不一致，直接报告该情况，不要修改无关代码。应用其余有效修复，针对所做修改运行相关检查，最后总结已定位的审查范围、已修复、已跳过及已验证的内容（若无需清理则直接说明）。`;

/** 项目级提示词文件路径：`<workspace>/.pi/system-prompts/simplify.md`。 */
export function projectSimplifyPromptPath(cwd: string): string {
	return join(cwd, CONFIG_DIR_NAME, "system-prompts", SIMPLIFY_PROMPT_FILE_NAME);
}

/** 用户级提示词文件路径：`~/.pi/agent/system-prompts/simplify.md`（遵循 `PI_CODING_AGENT_DIR`）。 */
export function userSimplifyPromptPath(agentDir = getAgentDir()): string {
	return join(agentDir, "system-prompts", SIMPLIFY_PROMPT_FILE_NAME);
}

/**
 * 按优先级解析 `/simplify` 提示词：受信任项目的项目级文件优先，其次用户级文件。
 * 缺失或纯空白文件视为未配置并静默回退；读取失败或超出大小限制时记录告警并尝试下一级。
 */
export function resolveSimplifyPrompt(
	options: ResolveSimplifyPromptOptions,
): SimplifyPromptResolution {
	const candidates: Array<{ scope: SimplifyPromptScope; path: string }> = [];
	if (options.projectTrusted) {
		candidates.push({ scope: "project", path: projectSimplifyPromptPath(options.cwd) });
	}
	candidates.push({ scope: "user", path: userSimplifyPromptPath(options.agentDir) });

	const errors: string[] = [];
	for (const candidate of candidates) {
		const read = readPromptFile(candidate.path);
		if (read.error !== undefined) {
			errors.push(read.error);
			continue;
		}
		if (read.text === undefined) continue;
		return { prompt: { ...candidate, text: read.text }, errors };
	}
	return { errors };
}

function readPromptFile(filePath: string): { text?: string; error?: string } {
	let raw: string;
	try {
		raw = readFileSync(filePath, "utf8");
	} catch (error) {
		if (isMissingFile(error)) return {};
		return { error: `无法读取 ${filePath}：${errorMessage(error)}` };
	}

	const bytes = Buffer.byteLength(raw, "utf8");
	if (bytes > MAX_SIMPLIFY_PROMPT_BYTES) {
		return {
			error: `${filePath} 大小为 ${bytes} 字节，超出 ${MAX_SIMPLIFY_PROMPT_BYTES} 字节上限，已忽略。`,
		};
	}

	const text = raw.trim();
	return text.length > 0 ? { text } : {};
}

function isMissingFile(error: unknown): boolean {
	const code = (error as { code?: unknown } | null)?.code;
	return code === "ENOENT" || code === "ENOTDIR" || code === "EISDIR";
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

export function registerSimplifyCommand(
	pi: ExtensionAPI,
	options: SimplifyCommandOptions = {},
): void {
	pi.registerCommand("simplify", {
		description: "审查变更代码并应用保持行为不变的清理修复（可选 PR、分支或路径）",
		handler: async (args, ctx) => {
			if (ctx.mode !== "tui" && ctx.mode !== "rpc") {
				throw new Error("/simplify 需要在 TUI 或 RPC 会话中运行。");
			}
			if (!ctx.isIdle()) {
				ctx.ui.notify("请等待当前代理回合结束后再运行 /simplify。", "warning");
				return;
			}

			const resolution = resolveSimplifyPrompt({
				cwd: ctx.cwd,
				projectTrusted: ctx.isProjectTrusted(),
				agentDir: options.agentDir,
			});
			if (ctx.hasUI) {
				for (const error of resolution.errors) {
					ctx.ui.notify(error, "warning");
				}
			}

			const workflow = resolution.prompt?.text ?? defaultCleanupWorkflow;
			const target = args.trim();
			pi.sendUserMessage(target ? `审查目标：${JSON.stringify(target)}\n\n${workflow}` : workflow);
		},
	});
}
