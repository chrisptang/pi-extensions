import { rm } from "node:fs/promises";
import { join } from "node:path";
import { CONFIG_DIR_NAME, getAgentDir } from "@earendil-works/pi-coding-agent";
import { enqueuePathMutation, readUtf8FileBounded, writeUtf8FileAtomic } from "./settings.js";

/** Basename of the prompt override file in both project and user scopes. */
export const PROMPT_FILE_NAME = "prompt-suggestion.md";
export const MAX_PROMPT_BYTES = 64 * 1024;

export type PromptScope = "project" | "user";

export interface ResolvedPromptFile {
	scope: PromptScope;
	path: string;
	text: string;
}

export interface PromptFileResolution {
	/** Effective prompt override, absent when both scopes are missing or blank. */
	prompt?: ResolvedPromptFile;
	/** Non-missing read failures for the caller to report through a mode-appropriate channel. */
	errors: string[];
}

export type ScopePromptReadResult =
	| { kind: "missing"; path: string }
	| { kind: "loaded"; path: string; text: string }
	| { kind: "error"; path: string; reason: string };

export interface ResolvePromptFileOptions {
	cwd: string;
	projectTrusted: boolean;
	agentDir?: string;
}

export interface WritePromptFileOptions {
	signal?: AbortSignal;
	beforeRename?: (temporaryPath: string, targetPath: string) => Promise<void>;
}

const promptQueues = new Map<string, Promise<void>>();

/** Path of the project-scope Markdown system prompt override. */
export function projectPromptPath(cwd: string): string {
	return join(cwd, CONFIG_DIR_NAME, "system-prompts", PROMPT_FILE_NAME);
}

/** Path of the user-scope Markdown system prompt override. */
export function userPromptPath(agentDir = getAgentDir()): string {
	return join(agentDir, "system-prompts", PROMPT_FILE_NAME);
}

/**
 * Read a single prompt override file after draining pending in-process writes for it.
 *
 * Missing, `ENOTDIR`, and `EISDIR` paths report `missing` so reads stay side-effect free.
 */
export async function readScopePromptFile(targetPath: string): Promise<ScopePromptReadResult> {
	await awaitPromptFileWrites(targetPath);
	try {
		const raw = await readUtf8FileBounded(targetPath, MAX_PROMPT_BYTES);
		const trimmed = raw.trim();
		return trimmed.length > 0
			? { kind: "loaded", path: targetPath, text: trimmed }
			: { kind: "missing", path: targetPath };
	} catch (error) {
		if (isMissingPromptError(error)) return { kind: "missing", path: targetPath };
		const message = error instanceof Error ? error.message : String(error);
		return { kind: "error", path: targetPath, reason: message };
	}
}

/**
 * Resolve the active Markdown system prompt override, preferring a trusted project file
 * over the user file. Whitespace-only files are treated as absent so the next scope applies.
 */
export async function resolvePromptFile(
	options: ResolvePromptFileOptions,
): Promise<PromptFileResolution> {
	const candidates: Array<{ scope: PromptScope; path: string }> = [];
	if (options.projectTrusted) {
		candidates.push({ scope: "project", path: projectPromptPath(options.cwd) });
	}
	candidates.push({ scope: "user", path: userPromptPath(options.agentDir) });

	const errors: string[] = [];
	for (const candidate of candidates) {
		const result = await readScopePromptFile(candidate.path);
		if (result.kind === "error") {
			errors.push(`Could not read ${candidate.path}: ${result.reason}`);
			continue;
		}
		if (result.kind === "loaded") {
			return {
				prompt: { scope: candidate.scope, path: candidate.path, text: result.text },
				errors,
			};
		}
	}
	return { errors };
}

/**
 * Write a system prompt override atomically, or delete it when the trimmed body is empty.
 *
 * Returns `"saved"` when content was written and `"removed"` when cleared to blank.
 */
export function writeScopePromptFile(
	targetPath: string,
	rawText: string,
	options: WritePromptFileOptions = {},
): Promise<"saved" | "removed"> {
	return enqueuePathMutation(promptQueues, targetPath, async () => {
		options.signal?.throwIfAborted();
		const trimmed = rawText.replace(/\r\n/g, "\n").replace(/\r/g, "\n").trim();
		if (trimmed.length === 0) {
			await rm(targetPath, { force: true });
			return "removed";
		}
		await writeUtf8FileAtomic(targetPath, `${trimmed}\n`, {
			maxBytes: MAX_PROMPT_BYTES,
			mode: 0o600,
			signal: options.signal,
			beforeRename: options.beforeRename,
		});
		return "saved";
	});
}

/** Remove a scope's system prompt override file if present. */
export function deleteScopePromptFile(
	targetPath: string,
	options: { signal?: AbortSignal } = {},
): Promise<void> {
	return enqueuePathMutation(promptQueues, targetPath, async () => {
		options.signal?.throwIfAborted();
		await rm(targetPath, { force: true });
	});
}

/** Wait for pending in-process prompt file writes for one path or all paths. */
export async function awaitPromptFileWrites(targetPath?: string): Promise<void> {
	if (targetPath !== undefined) {
		await promptQueues.get(targetPath);
		return;
	}
	await Promise.all([...promptQueues.values()]);
}

function isMissingPromptError(error: unknown): boolean {
	const code = (error as { code?: unknown } | null)?.code;
	return code === "ENOENT" || code === "ENOTDIR" || code === "EISDIR";
}
