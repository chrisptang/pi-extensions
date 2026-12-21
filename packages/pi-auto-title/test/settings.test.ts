import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "vitest";
import {
	DEFAULT_AUTO_TITLE_SETTINGS,
	DEFAULT_REFRESH_INTERVAL,
	loadSettings,
	MAX_REFRESH_INTERVAL,
	MIN_REFRESH_INTERVAL,
	normalizeSettings,
	projectSettingsFilePath,
	saveUserSettings,
	userSettingsFilePath,
} from "../src/settings.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) rmSync(dir, { recursive: true, force: true });
	}
});

test("defaults refreshInterval to 5 without creating files on read", () => {
	const agentDir = join(makeTempDir("auto-title-settings-"), "missing-agent");
	const settings = loadSettings({ agentDir });
	assert.equal(DEFAULT_REFRESH_INTERVAL, 5);
	assert.equal(MIN_REFRESH_INTERVAL, 2);
	assert.equal(MAX_REFRESH_INTERVAL, 20);
	assert.equal(DEFAULT_AUTO_TITLE_SETTINGS.refreshInterval, 5);
	assert.equal(settings.refreshInterval, 5);
	assert.equal(existsSync(agentDir), false);
	assert.equal(existsSync(userSettingsFilePath(agentDir)), false);
});

test.each([2, 3, 5, 10, 20])("accepts valid refreshInterval %d", (value) => {
	assert.equal(normalizeSettings({ refreshInterval: value }).refreshInterval, value);
	const agentDir = makeTempDir("auto-title-valid-");
	writeFileSync(userSettingsFilePath(agentDir), JSON.stringify({ refreshInterval: value }));
	assert.equal(loadSettings({ agentDir }).refreshInterval, value);
});

test.each([0, 1, -5, 21, 100, 2.5, Number.NaN, Number.POSITIVE_INFINITY, "5", null, true])(
	"ignores invalid refreshInterval %p and falls back to 5",
	(value) => {
		assert.equal(normalizeSettings({ refreshInterval: value }).refreshInterval, undefined);
		const agentDir = makeTempDir("auto-title-invalid-");
		writeFileSync(userSettingsFilePath(agentDir), JSON.stringify({ refreshInterval: value }));
		assert.equal(loadSettings({ agentDir }).refreshInterval, 5);
	},
);

test("applies trusted project override over user refreshInterval and ignores untrusted", () => {
	const agentDir = makeTempDir("auto-title-user-");
	const cwd = makeTempDir("auto-title-project-");
	writeFileSync(userSettingsFilePath(agentDir), JSON.stringify({ refreshInterval: 8 }));
	const projectFile = projectSettingsFilePath(cwd);
	mkdirSync(join(cwd, ".pi"), { recursive: true });
	writeFileSync(projectFile, JSON.stringify({ refreshInterval: 3 }));

	assert.equal(loadSettings({ agentDir, cwd, isProjectTrusted: false }).refreshInterval, 8);
	assert.equal(loadSettings({ agentDir, cwd, isProjectTrusted: true }).refreshInterval, 3);
});

test("saveUserSettings persists refreshInterval while preserving unknown fields", async () => {
	const agentDir = makeTempDir("auto-title-save-");
	const file = userSettingsFilePath(agentDir);
	writeFileSync(file, JSON.stringify({ customField: "keep-me", triggerTurn: 1 }));
	const saved = await saveUserSettings({ refreshInterval: 10 }, agentDir);
	assert.equal(saved.refreshInterval, 10);
	const disk = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
	assert.equal(disk.customField, "keep-me");
	assert.equal(disk.triggerTurn, 1);
	assert.equal(disk.refreshInterval, 10);
});
