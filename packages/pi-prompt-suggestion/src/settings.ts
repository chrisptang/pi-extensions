import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { mkdir, open, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { CONFIG_DIR_NAME, getAgentDir } from "@earendil-works/pi-coding-agent";

export const SETTINGS_FILE_NAME = "pi-prompt-suggestion.json";
export const MAX_SETTINGS_BYTES = 64 * 1024;
export const MIN_USER_MESSAGES_LIMIT = 1;
export const MAX_USER_MESSAGES_LIMIT = 20;
export const MIN_SUGGESTION_CHARS = 20;
export const MAX_SUGGESTION_CHARS = 10_000;
export const DEFAULT_MAX_SUGGESTION_CHARS = 200;
export const MIN_OUTPUT_TOKENS = 256;
export const MAX_OUTPUT_TOKENS = 131_072;
export const DEFAULT_MAX_OUTPUT_TOKENS = 16_384;
export const MIN_CONTEXT_TURNS = 1;
export const MAX_CONTEXT_TURNS = 100;
export const DEFAULT_MAX_CONTEXT_TURNS = 10;
export const MIN_CONTEXT_CHARS = 500;
export const MAX_CONTEXT_CHARS = 1_000_000;
export const DEFAULT_MAX_CONTEXT_CHARS = 100_000;
export const MIN_TOOL_NAMES_PER_MESSAGE = 1;
export const MAX_TOOL_NAMES_PER_MESSAGE = 100;
export const DEFAULT_MAX_TOOL_NAMES_PER_MESSAGE = 8;

export interface PromptSuggestionSettings {
	enabled: boolean;
	minUserMessages: number;
	/** Soft length target injected into the built-in system prompt; output is never truncated. */
	maxChars: number;
	/** Max output tokens passed to `streamSimple` (includes reasoning tokens when the model thinks). */
	maxOutputTokens: number;
	/** Maximum number of most recent user turns scanned in reverse chronological order. */
	maxTurns: number;
	/** Maximum character budget accumulated while walking the active branch newest-first. */
	maxContextChars: number;
	/** Represent user/tool image attachments with short placeholders in extracted context. */
	includeImagePlaceholders: boolean;
	/** Include unique tool-call name summaries for assistant messages in extracted context. */
	includeToolNames: boolean;
	/** Cap unique tool names listed per assistant message when `includeToolNames` is enabled. */
	maxToolNamesPerMessage: number;
	/** Include text/image content from `toolResult` messages inside the context character budget. */
	includeToolResults: boolean;
	model?: string;
	skipOnAbort: boolean;
}

export type PartialPromptSuggestionSettings = Partial<PromptSuggestionSettings>;

export const DEFAULT_SETTINGS: Readonly<PromptSuggestionSettings> = {
	enabled: true,
	minUserMessages: 2,
	maxChars: DEFAULT_MAX_SUGGESTION_CHARS,
	maxOutputTokens: DEFAULT_MAX_OUTPUT_TOKENS,
	maxTurns: DEFAULT_MAX_CONTEXT_TURNS,
	maxContextChars: DEFAULT_MAX_CONTEXT_CHARS,
	includeImagePlaceholders: true,
	includeToolNames: true,
	maxToolNamesPerMessage: DEFAULT_MAX_TOOL_NAMES_PER_MESSAGE,
	includeToolResults: false,
	skipOnAbort: true,
};

export type SettingsScope = "user" | "project";

export type SettingsFileLoadResult =
	| { kind: "missing"; path: string }
	| { kind: "invalid"; path: string; reason: string }
	| { kind: "loaded"; path: string; settings: PartialPromptSuggestionSettings };

export interface EffectiveSettingsLoadResult {
	settings: PromptSuggestionSettings;
	user: SettingsFileLoadResult;
	project?: SettingsFileLoadResult;
	overriddenByProject: readonly (keyof PromptSuggestionSettings)[];
	warnings: string[];
}

export interface LoadEffectiveSettingsOptions {
	cwd: string;
	projectTrusted: boolean;
	agentDir?: string;
}

export type PromptSuggestionSettingsPatch = {
	[K in keyof PromptSuggestionSettings]?: K extends "model"
		? string | undefined
		: PromptSuggestionSettings[K];
};

export interface UpdateSettingsOptions {
	settingsPath?: string;
	signal?: AbortSignal;
	beforeRename?: (temporaryPath: string, targetPath: string) => Promise<void>;
}

type SettingsDocument = Record<string, unknown>;

const INTEGER_BOUNDS: ReadonlyArray<{
	key:
		| "minUserMessages"
		| "maxChars"
		| "maxOutputTokens"
		| "maxTurns"
		| "maxContextChars"
		| "maxToolNamesPerMessage";
	min: number;
	max: number;
}> = [
	{ key: "minUserMessages", min: MIN_USER_MESSAGES_LIMIT, max: MAX_USER_MESSAGES_LIMIT },
	{ key: "maxChars", min: MIN_SUGGESTION_CHARS, max: MAX_SUGGESTION_CHARS },
	{ key: "maxOutputTokens", min: MIN_OUTPUT_TOKENS, max: MAX_OUTPUT_TOKENS },
	{ key: "maxTurns", min: MIN_CONTEXT_TURNS, max: MAX_CONTEXT_TURNS },
	{ key: "maxContextChars", min: MIN_CONTEXT_CHARS, max: MAX_CONTEXT_CHARS },
	{
		key: "maxToolNamesPerMessage",
		min: MIN_TOOL_NAMES_PER_MESSAGE,
		max: MAX_TOOL_NAMES_PER_MESSAGE,
	},
];

const BOOLEAN_KEYS: ReadonlyArray<
	"enabled" | "includeImagePlaceholders" | "includeToolNames" | "includeToolResults" | "skipOnAbort"
> = [
	"enabled",
	"includeImagePlaceholders",
	"includeToolNames",
	"includeToolResults",
	"skipOnAbort",
];

const ALL_SETTINGS_KEYS: ReadonlyArray<keyof PromptSuggestionSettings> = [
	...BOOLEAN_KEYS,
	...INTEGER_BOUNDS.map((entry) => entry.key),
	"model",
];

const mutationQueues = new Map<string, Promise<void>>();

/** Canonical user-scope settings file path. */
export function userSettingsPath(agentDir = getAgentDir()): string {
	return join(agentDir, SETTINGS_FILE_NAME);
}

/** Canonical project-scope settings file path. */
export function projectSettingsPath(cwd: string): string {
	return join(cwd, CONFIG_DIR_NAME, SETTINGS_FILE_NAME);
}

/** Validate a `provider/model-id` reference without whitespace or control characters. */
export function parseModelReference(
	reference: string,
): { provider: string; modelId: string } | undefined {
	if (/[\s\p{Cc}]/u.test(reference)) return undefined;
	const separator = reference.indexOf("/");
	if (separator <= 0 || separator === reference.length - 1) return undefined;
	return {
		provider: reference.slice(0, separator),
		modelId: reference.slice(separator + 1),
	};
}

/** Validate and extract recognized settings fields from a decoded JSON value. */
export function normalizeSettings(value: unknown): PartialPromptSuggestionSettings | undefined {
	if (!isPlainObject(value)) return undefined;
	const normalized: PartialPromptSuggestionSettings = {};

	for (const key of BOOLEAN_KEYS) {
		if (!Object.hasOwn(value, key)) continue;
		const raw = Reflect.get(value, key);
		if (typeof raw !== "boolean") return undefined;
		normalized[key] = raw;
	}

	for (const { key, min, max } of INTEGER_BOUNDS) {
		if (!Object.hasOwn(value, key)) continue;
		const raw = Reflect.get(value, key);
		if (typeof raw !== "number" || !Number.isInteger(raw) || raw < min || raw > max) {
			return undefined;
		}
		normalized[key] = raw;
	}

	if (Object.hasOwn(value, "model")) {
		const model = Reflect.get(value, "model");
		if (typeof model !== "string" || !parseModelReference(model)) return undefined;
		normalized.model = model;
	}

	return normalized;
}

/** Read and validate a single settings file after waiting for pending in-process writes. */
export async function readSettingsFile(
	settingsPath = userSettingsPath(),
): Promise<SettingsFileLoadResult> {
	await awaitSettingsWrites(settingsPath);
	let contents: string;
	try {
		contents = await readUtf8FileBounded(settingsPath, MAX_SETTINGS_BYTES);
	} catch (error) {
		if (isNodeError(error) && error.code === "ENOENT") {
			return { kind: "missing", path: settingsPath };
		}
		return { kind: "invalid", path: settingsPath, reason: formatError(error) };
	}

	let parsed: unknown;
	try {
		parsed = JSON.parse(contents) as unknown;
	} catch {
		return { kind: "invalid", path: settingsPath, reason: "invalid JSON" };
	}

	const settings = normalizeSettings(parsed);
	if (!settings) {
		return {
			kind: "invalid",
			path: settingsPath,
			reason:
				`expected JSON object with optional enabled, includeImagePlaceholders, includeToolNames, includeToolResults, skipOnAbort (booleans), ` +
				`minUserMessages (${MIN_USER_MESSAGES_LIMIT}-${MAX_USER_MESSAGES_LIMIT}), ` +
				`maxChars (${MIN_SUGGESTION_CHARS}-${MAX_SUGGESTION_CHARS}), ` +
				`maxOutputTokens (${MIN_OUTPUT_TOKENS}-${MAX_OUTPUT_TOKENS}), ` +
				`maxTurns (${MIN_CONTEXT_TURNS}-${MAX_CONTEXT_TURNS}), ` +
				`maxContextChars (${MIN_CONTEXT_CHARS}-${MAX_CONTEXT_CHARS}), ` +
				`maxToolNamesPerMessage (${MIN_TOOL_NAMES_PER_MESSAGE}-${MAX_TOOL_NAMES_PER_MESSAGE}), and model ("provider/model-id")`,
		};
	}
	return { kind: "loaded", path: settingsPath, settings };
}

/** Resolve defaults -> user settings -> trusted project overrides without creating files. */
export async function loadEffectiveSettings(
	options: LoadEffectiveSettingsOptions,
): Promise<EffectiveSettingsLoadResult> {
	const user = await readSettingsFile(userSettingsPath(options.agentDir));
	const project = options.projectTrusted
		? await readSettingsFile(projectSettingsPath(options.cwd))
		: undefined;

	const warnings: string[] = [];
	const merged: PromptSuggestionSettings = { ...DEFAULT_SETTINGS };
	if (user.kind === "loaded") {
		Object.assign(merged, user.settings);
	} else if (user.kind === "invalid") {
		warnings.push(`pi-prompt-suggestion user settings ignored (${user.path}): ${user.reason}.`);
	}

	const overriddenByProject: (keyof PromptSuggestionSettings)[] = [];
	if (project?.kind === "loaded") {
		for (const key of Object.keys(project.settings) as (keyof PromptSuggestionSettings)[]) {
			if (project.settings[key] !== undefined) {
				Reflect.set(merged, key, project.settings[key]);
				overriddenByProject.push(key);
			}
		}
	} else if (project?.kind === "invalid") {
		warnings.push(
			`pi-prompt-suggestion project settings ignored (${project.path}): ${project.reason}.`,
		);
	}

	return { settings: merged, user, project, overriddenByProject, warnings };
}

/**
 * Apply an atomic, serialized in-process update to a settings file.
 *
 * Unknown fields are preserved and malformed existing files block the write rather
 * than being replaced with defaults. Ordering applies within one Node.js process.
 */
export function updateSettingsFile(
	patch: PromptSuggestionSettingsPatch,
	options: UpdateSettingsOptions = {},
): Promise<PartialPromptSuggestionSettings> {
	const targetPath = options.settingsPath ?? userSettingsPath();
	return enqueueMutation(targetPath, async () => {
		options.signal?.throwIfAborted();
		const current = await readDocumentForUpdate(targetPath);
		const updated = applyPatch(current, patch);
		const normalized = normalizeSettings(updated);
		if (!normalized) {
			throw new Error(`pi-prompt-suggestion settings at ${targetPath} are invalid.`);
		}
		await writeUtf8FileAtomic(targetPath, `${JSON.stringify(updated, null, 2)}\n`, {
			maxBytes: MAX_SETTINGS_BYTES,
			mode: 0o600,
			signal: options.signal,
			beforeRename: options.beforeRename,
		});
		return normalized;
	});
}

/** Wait for pending in-process settings writes for one file or all files. */
export async function awaitSettingsWrites(settingsPath?: string): Promise<void> {
	if (settingsPath !== undefined) {
		await mutationQueues.get(settingsPath);
		return;
	}
	await Promise.all([...mutationQueues.values()]);
}

export function enqueuePathMutation<T>(
	queues: Map<string, Promise<void>>,
	targetPath: string,
	mutation: () => Promise<T>,
): Promise<T> {
	const previous = queues.get(targetPath) ?? Promise.resolve();
	const result = previous.then(mutation, mutation);
	const settled = result.then(
		() => undefined,
		() => undefined,
	);
	queues.set(targetPath, settled);
	void settled.finally(() => {
		if (queues.get(targetPath) === settled) queues.delete(targetPath);
	});
	return result;
}

export async function readUtf8FileBounded(targetPath: string, maxBytes: number): Promise<string> {
	const flags = constants.O_RDONLY | (constants.O_NONBLOCK ?? 0);
	const handle = await open(targetPath, flags);
	try {
		const stats = await handle.stat();
		if (!stats.isFile()) throw new Error("path is not a regular file");
		if (stats.size > maxBytes) throw new Error(`file exceeds ${maxBytes} bytes`);

		const buffer = Buffer.alloc(maxBytes + 1);
		let offset = 0;
		while (offset < buffer.byteLength) {
			const { bytesRead } = await handle.read(buffer, offset, buffer.byteLength - offset, offset);
			if (bytesRead === 0) break;
			offset += bytesRead;
		}
		if (offset > maxBytes) throw new Error(`file exceeds ${maxBytes} bytes`);
		try {
			return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
				buffer.subarray(0, offset),
			);
		} catch {
			throw new Error("file is not valid UTF-8");
		}
	} finally {
		await handle.close();
	}
}

export interface AtomicWriteOptions {
	maxBytes: number;
	mode: number;
	signal?: AbortSignal;
	beforeRename?: (temporaryPath: string, targetPath: string) => Promise<void>;
}

export async function writeUtf8FileAtomic(
	targetPath: string,
	contents: string,
	options: AtomicWriteOptions,
): Promise<void> {
	options.signal?.throwIfAborted();
	if (Buffer.byteLength(contents, "utf8") > options.maxBytes) {
		throw new Error(`content exceeds ${options.maxBytes} bytes`);
	}
	const directory = dirname(targetPath);
	await mkdir(directory, { recursive: true });
	options.signal?.throwIfAborted();
	const temporaryPath = join(
		directory,
		`.${basename(targetPath)}.${process.pid}.${randomUUID()}.tmp`,
	);
	try {
		await writeFile(temporaryPath, contents, {
			encoding: "utf8",
			flag: "wx",
			mode: options.mode,
			signal: options.signal,
		});
		await options.beforeRename?.(temporaryPath, targetPath);
		options.signal?.throwIfAborted();
		await rename(temporaryPath, targetPath);
	} catch (error) {
		await rm(temporaryPath, { force: true }).catch(() => undefined);
		throw error;
	}
}

function enqueueMutation<T>(targetPath: string, mutation: () => Promise<T>): Promise<T> {
	return enqueuePathMutation(mutationQueues, targetPath, mutation);
}

async function readDocumentForUpdate(targetPath: string): Promise<SettingsDocument> {
	let contents: string;
	try {
		contents = await readUtf8FileBounded(targetPath, MAX_SETTINGS_BYTES);
	} catch (error) {
		if (isNodeError(error) && error.code === "ENOENT") return {};
		throw new Error(
			`pi-prompt-suggestion settings at ${targetPath} are unreadable: ${formatError(error)}`,
		);
	}

	let parsed: unknown;
	try {
		parsed = JSON.parse(contents) as unknown;
	} catch {
		throw new Error(`pi-prompt-suggestion settings at ${targetPath} contain invalid JSON.`);
	}
	if (!isPlainObject(parsed) || !normalizeSettings(parsed)) {
		throw new Error(`pi-prompt-suggestion settings at ${targetPath} have an invalid schema.`);
	}
	return parsed;
}

function applyPatch(
	current: SettingsDocument,
	patch: PromptSuggestionSettingsPatch,
): SettingsDocument {
	const updated: SettingsDocument = { ...current };
	for (const key of ALL_SETTINGS_KEYS) {
		if (!Object.hasOwn(patch, key)) continue;
		const value = patch[key];
		if (value === undefined) delete updated[key];
		else updated[key] = value;
	}
	return updated;
}

function isPlainObject(value: unknown): value is SettingsDocument {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
	return error instanceof Error && "code" in error;
}

function formatError(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
