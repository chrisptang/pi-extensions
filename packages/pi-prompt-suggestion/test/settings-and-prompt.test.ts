import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	deleteScopePromptFile,
	projectPromptPath,
	readScopePromptFile,
	resolvePromptFile,
	userPromptPath,
	writeScopePromptFile,
} from "../src/prompt-file.js";
import {
	DEFAULT_SETTINGS,
	loadEffectiveSettings,
	normalizeSettings,
	parseModelReference,
	projectSettingsPath,
	readSettingsFile,
	updateSettingsFile,
	userSettingsPath,
} from "../src/settings.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

afterEach(async () => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) await rm(dir, { recursive: true, force: true });
	}
});

describe("settings validation and loading", () => {
	it("returns defaults without creating missing settings files", async () => {
		const agentDir = await makeTempDir("pi-ps-agent-");
		const cwd = await makeTempDir("pi-ps-cwd-");

		const loaded = await loadEffectiveSettings({ cwd, projectTrusted: true, agentDir });
		expect(loaded.settings).toEqual(DEFAULT_SETTINGS);
		expect(loaded.user.kind).toBe("missing");
		expect(loaded.project?.kind).toBe("missing");
		expect(loaded.warnings).toEqual([]);
		expect(await readdir(agentDir)).toEqual([]);
		expect(await readdir(cwd)).toEqual([]);
	});

	it("validates model references and schema bounds", () => {
		expect(parseModelReference("anthropic/claude-haiku-4-5")).toEqual({
			provider: "anthropic",
			modelId: "claude-haiku-4-5",
		});
		expect(parseModelReference("openrouter/openai/gpt-4o-mini")).toEqual({
			provider: "openrouter",
			modelId: "openai/gpt-4o-mini",
		});
		expect(parseModelReference("no-slash")).toBeUndefined();
		expect(parseModelReference("/missing-provider")).toBeUndefined();
		expect(parseModelReference("missing-model/")).toBeUndefined();
		expect(parseModelReference("bad/model id")).toBeUndefined();
		expect(parseModelReference("bad/model\n")).toBeUndefined();

		expect(DEFAULT_SETTINGS).toEqual({
			enabled: true,
			minUserMessages: 2,
			maxChars: 200,
			maxOutputTokens: 16_384,
			maxTurns: 10,
			maxContextChars: 100_000,
			includeImagePlaceholders: true,
			includeToolNames: true,
			maxToolNamesPerMessage: 8,
			includeToolResults: false,
			skipOnAbort: true,
		});

		expect(
			normalizeSettings({
				enabled: false,
				minUserMessages: 3,
				maxChars: 500,
				maxOutputTokens: 32_768,
				maxTurns: 15,
				maxContextChars: 200_000,
				includeImagePlaceholders: false,
				includeToolNames: false,
				maxToolNamesPerMessage: 16,
				includeToolResults: true,
				model: "openai/gpt-5-mini",
				skipOnAbort: false,
				unknownField: "kept",
			}),
		).toEqual({
			enabled: false,
			minUserMessages: 3,
			maxChars: 500,
			maxOutputTokens: 32_768,
			maxTurns: 15,
			maxContextChars: 200_000,
			includeImagePlaceholders: false,
			includeToolNames: false,
			maxToolNamesPerMessage: 16,
			includeToolResults: true,
			model: "openai/gpt-5-mini",
			skipOnAbort: false,
		});
		expect(normalizeSettings({ maxChars: 10_001 })).toBeUndefined();
		expect(normalizeSettings({ maxChars: 19 })).toBeUndefined();
		expect(normalizeSettings({ maxChars: 120.5 })).toBeUndefined();
		expect(normalizeSettings({ maxOutputTokens: 255 })).toBeUndefined();
		expect(normalizeSettings({ maxOutputTokens: 131_073 })).toBeUndefined();
		expect(normalizeSettings({ maxTurns: 0 })).toBeUndefined();
		expect(normalizeSettings({ maxTurns: 101 })).toBeUndefined();
		expect(normalizeSettings({ maxContextChars: 499 })).toBeUndefined();
		expect(normalizeSettings({ maxContextChars: 1_000_001 })).toBeUndefined();
		expect(normalizeSettings({ maxToolNamesPerMessage: 0 })).toBeUndefined();
		expect(normalizeSettings({ maxToolNamesPerMessage: 101 })).toBeUndefined();
		expect(normalizeSettings({ includeImagePlaceholders: "true" })).toBeUndefined();
		expect(normalizeSettings({ includeToolNames: 0 })).toBeUndefined();
		expect(normalizeSettings({ includeToolResults: "no" })).toBeUndefined();
		expect(normalizeSettings({ minUserMessages: 0 })).toBeUndefined();
		expect(normalizeSettings({ minUserMessages: 21 })).toBeUndefined();
		expect(normalizeSettings({ enabled: "yes" })).toBeUndefined();
		expect(normalizeSettings({ skipOnAbort: 1 })).toBeUndefined();
		expect(normalizeSettings({ model: "invalid" })).toBeUndefined();
		expect(normalizeSettings([])).toBeUndefined();
	});

	it("merges user and trusted project overrides while ignoring untrusted projects", async () => {
		const agentDir = await makeTempDir("pi-ps-agent-");
		const cwd = await makeTempDir("pi-ps-cwd-");
		await updateSettingsFile(
			{ enabled: true, minUserMessages: 3, maxChars: 140, model: "anthropic/claude-haiku-4-5" },
			{ settingsPath: userSettingsPath(agentDir) },
		);
		await updateSettingsFile(
			{ minUserMessages: 4, maxChars: 100 },
			{ settingsPath: projectSettingsPath(cwd) },
		);

		const trusted = await loadEffectiveSettings({ cwd, projectTrusted: true, agentDir });
		expect(trusted.settings).toEqual({
			...DEFAULT_SETTINGS,
			enabled: true,
			minUserMessages: 4,
			maxChars: 100,
			model: "anthropic/claude-haiku-4-5",
			skipOnAbort: true,
		});
		expect(trusted.overriddenByProject).toEqual(["minUserMessages", "maxChars"]);

		const untrusted = await loadEffectiveSettings({ cwd, projectTrusted: false, agentDir });
		expect(untrusted.settings.minUserMessages).toBe(3);
		expect(untrusted.settings.maxChars).toBe(140);
		expect(untrusted.project).toBeUndefined();
		expect(untrusted.overriddenByProject).toEqual([]);
	});

	it("ignores malformed JSON with a warning and refuses to overwrite it", async () => {
		const agentDir = await makeTempDir("pi-ps-agent-");
		const cwd = await makeTempDir("pi-ps-cwd-");
		const target = userSettingsPath(agentDir);
		await writeFile(target, "{not valid json", "utf8");

		const loaded = await loadEffectiveSettings({ cwd, projectTrusted: false, agentDir });
		expect(loaded.settings).toEqual(DEFAULT_SETTINGS);
		expect(loaded.user.kind).toBe("invalid");
		expect(loaded.warnings).toHaveLength(1);

		await expect(updateSettingsFile({ enabled: false }, { settingsPath: target })).rejects.toThrow(
			/invalid JSON/,
		);
		expect(await readFile(target, "utf8")).toBe("{not valid json");
	});

	it("preserves unknown fields, clears unset model, cleans failed temp files, and serializes writes", async () => {
		const agentDir = await makeTempDir("pi-ps-agent-");
		const target = userSettingsPath(agentDir);
		await writeFile(
			target,
			`${JSON.stringify({ enabled: true, customKeep: { nested: 42 }, model: "a/b" }, null, 2)}\n`,
			"utf8",
		);

		await expect(
			updateSettingsFile(
				{ maxChars: 80 },
				{
					settingsPath: target,
					beforeRename: async () => {
						throw new Error("simulated rename failure");
					},
				},
			),
		).rejects.toThrow("simulated rename failure");

		// Original content and directory remain clean (no leaked temp files).
		expect(JSON.parse(await readFile(target, "utf8"))).toEqual({
			enabled: true,
			customKeep: { nested: 42 },
			model: "a/b",
		});
		expect(await readdir(agentDir)).toEqual(["pi-prompt-suggestion.json"]);

		// Queue recovers after a failed write and preserves both concurrent patches.
		const [first, second] = await Promise.all([
			updateSettingsFile({ maxChars: 120 }, { settingsPath: target }),
			updateSettingsFile({ model: undefined, skipOnAbort: false }, { settingsPath: target }),
		]);
		expect(first.maxChars).toBe(120);
		expect(second).toEqual({ enabled: true, maxChars: 120, skipOnAbort: false });

		const raw = JSON.parse(await readFile(target, "utf8")) as Record<string, unknown>;
		expect(raw).toEqual({
			enabled: true,
			customKeep: { nested: 42 },
			maxChars: 120,
			skipOnAbort: false,
		});
		expect((await readSettingsFile(target)).kind).toBe("loaded");
	});
});

describe("prompt-file override resolution and writes", () => {
	it("prefers trusted project override, falls back past whitespace-only files to user, and ignores untrusted projects", async () => {
		const agentDir = await makeTempDir("pi-ps-agent-");
		const cwd = await makeTempDir("pi-ps-cwd-");
		const userPath = userPromptPath(agentDir);
		const projPath = projectPromptPath(cwd);

		expect(
			(await resolvePromptFile({ cwd, projectTrusted: true, agentDir })).prompt,
		).toBeUndefined();

		expect(await writeScopePromptFile(userPath, "  User custom prompt \r\n")).toBe("saved");
		const userOnly = await resolvePromptFile({ cwd, projectTrusted: true, agentDir });
		expect(userOnly.prompt).toEqual({ scope: "user", path: userPath, text: "User custom prompt" });

		// Whitespace-only file is treated as absent.
		await writeFile(projPath.replace("prompt-suggestion.md", ""), "").catch(() => undefined);
		await writeScopePromptFile(projPath, "Project prompt");
		expect((await resolvePromptFile({ cwd, projectTrusted: false, agentDir })).prompt).toEqual({
			scope: "user",
			path: userPath,
			text: "User custom prompt",
		});
		expect((await resolvePromptFile({ cwd, projectTrusted: true, agentDir })).prompt).toEqual({
			scope: "project",
			path: projPath,
			text: "Project prompt",
		});

		await writeFile(projPath, "   \n\t  ", "utf8");
		expect((await resolvePromptFile({ cwd, projectTrusted: true, agentDir })).prompt?.scope).toBe(
			"user",
		);
	});

	it("deletes override file when saved empty or explicitly reset", async () => {
		const agentDir = await makeTempDir("pi-ps-agent-");
		const userPath = userPromptPath(agentDir);
		await writeScopePromptFile(userPath, "Keep suggestions terse.");
		expect((await readScopePromptFile(userPath)).kind).toBe("loaded");

		expect(await writeScopePromptFile(userPath, "   \n  ")).toBe("removed");
		expect((await readScopePromptFile(userPath)).kind).toBe("missing");

		await writeScopePromptFile(userPath, "Second prompt");
		await deleteScopePromptFile(userPath);
		expect((await readScopePromptFile(userPath)).kind).toBe("missing");
	});
});
