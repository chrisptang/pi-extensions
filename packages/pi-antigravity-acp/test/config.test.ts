import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import {
	isPermissionMode,
	isToolActivityMode,
	loadConfig,
	resolveConfigPath,
	resolveConfigRoot,
	resolveLegacyConfigPath,
	resolvePiAgentDir,
	savePermissionMode,
	savePiToolsOnly,
	saveToolActivityMode,
} from "../src/config.js";

const directories: string[] = [];
const originalAgentDir = process.env.PI_CODING_AGENT_DIR;

function tempDirectory(prefix: string): string {
	const directory = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
	directories.push(directory);
	return directory;
}

function useAgentDir(): string {
	const directory = tempDirectory("antigravity-acp-agent-");
	process.env.PI_CODING_AGENT_DIR = directory;
	return directory;
}

afterEach(() => {
	if (originalAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = originalAgentDir;
	for (const directory of directories.splice(0)) {
		fs.rmSync(directory, { recursive: true, force: true });
	}
});

describe("settings paths", () => {
	it("keeps settings in the unscoped package file and credentials under the provider directory", () => {
		const agentDir = useAgentDir();
		expect(resolvePiAgentDir()).toBe(agentDir);
		expect(resolveConfigPath()).toBe(path.join(agentDir, "pi-antigravity-acp.json"));
		expect(resolveConfigRoot()).toBe(path.join(agentDir, "antigravity-acp-provider"));
		expect(resolveLegacyConfigPath()).toBe(
			path.join(agentDir, "antigravity-acp-provider", "config.json"),
		);
	});
});

describe("settings loading", () => {
	it("returns defaults for a missing file without creating anything", () => {
		const agentDir = useAgentDir();
		expect(loadConfig()).toEqual({
			permissions: "yolo",
			toolActivity: "compact",
			nativeWorkflows: false,
			piToolsOnly: true,
		});
		expect(fs.readdirSync(agentDir)).toEqual([]);
	});

	it("reads the legacy provider file read-only until the canonical file exists", () => {
		const agentDir = useAgentDir();
		const legacy = resolveLegacyConfigPath();
		fs.mkdirSync(path.dirname(legacy), { recursive: true });
		fs.writeFileSync(
			legacy,
			JSON.stringify({ permissions: "default", runtimeUpdates: "notify", toolActivity: "off" }),
		);
		expect(loadConfig().permissions).toBe("default");
		expect(fs.existsSync(path.join(agentDir, "pi-antigravity-acp.json"))).toBe(false);

		fs.writeFileSync(resolveConfigPath(), JSON.stringify({ permissions: "auto" }));
		expect(loadConfig().permissions).toBe("auto");
	});

	it("ignores invalid values and malformed files without rewriting them", () => {
		const directory = tempDirectory("antigravity-acp-invalid-");
		const file = path.join(directory, "settings.json");
		fs.writeFileSync(
			file,
			JSON.stringify({
				permissions: "bogus",
				toolActivity: "bogus",
				nativeWorkflows: "true",
				piToolsOnly: "false",
			}),
		);
		expect(loadConfig(file)).toEqual({
			permissions: "yolo",
			toolActivity: "compact",
			nativeWorkflows: false,
			piToolsOnly: true,
		});

		fs.writeFileSync(file, "{not json");
		expect(loadConfig(file).permissions).toBe("yolo");
		expect(fs.readFileSync(file, "utf8")).toBe("{not json");
	});

	it("requires an explicit nativeWorkflows true", () => {
		const directory = tempDirectory("antigravity-acp-workflows-");
		const file = path.join(directory, "settings.json");
		for (const value of [undefined, false, "true", 1, null]) {
			fs.writeFileSync(file, JSON.stringify({ nativeWorkflows: value }));
			expect(loadConfig(file).nativeWorkflows).toBe(false);
		}
		fs.writeFileSync(file, JSON.stringify({ nativeWorkflows: true }));
		expect(loadConfig(file).nativeWorkflows).toBe(true);
	});

	it("defaults piToolsOnly to true and persists explicit boolean overrides", () => {
		const directory = tempDirectory("antigravity-acp-pi-tools-only-");
		const file = path.join(directory, "settings.json");
		for (const value of [undefined, "false", 0, null]) {
			fs.writeFileSync(file, JSON.stringify({ piToolsOnly: value }));
			expect(loadConfig(file).piToolsOnly).toBe(true);
		}
		savePiToolsOnly(false, file);
		expect(loadConfig(file).piToolsOnly).toBe(false);
		savePiToolsOnly(true, file);
		expect(loadConfig(file).piToolsOnly).toBe(true);
	});
});

describe("settings persistence", () => {
	it("creates the canonical file on the first explicit save with private permissions", () => {
		const agentDir = useAgentDir();
		savePermissionMode("auto");
		const file = path.join(agentDir, "pi-antigravity-acp.json");
		expect(JSON.parse(fs.readFileSync(file, "utf8"))).toEqual({ permissions: "auto" });
		expect(fs.statSync(file).mode & 0o777).toBe(0o600);
		expect(fs.readdirSync(agentDir)).toEqual(["pi-antigravity-acp.json"]);
	});

	it("preserves unknown fields and untouched settings across saves", () => {
		const directory = tempDirectory("antigravity-acp-preserve-");
		const file = path.join(directory, "settings.json");
		fs.writeFileSync(
			file,
			JSON.stringify({ nativeWorkflows: true, runtimeUpdates: "notify", future: { a: 1 } }),
		);
		savePermissionMode("default", file);
		saveToolActivityMode("full", file);
		expect(JSON.parse(fs.readFileSync(file, "utf8"))).toEqual({
			nativeWorkflows: true,
			runtimeUpdates: "notify",
			future: { a: 1 },
			permissions: "default",
			toolActivity: "full",
		});
		expect(loadConfig(file)).toEqual({
			permissions: "default",
			toolActivity: "full",
			nativeWorkflows: true,
			piToolsOnly: true,
		});
	});

	it("seeds the first canonical save from the legacy file and leaves the legacy file untouched", () => {
		useAgentDir();
		const legacy = resolveLegacyConfigPath();
		fs.mkdirSync(path.dirname(legacy), { recursive: true });
		const original = JSON.stringify({ permissions: "default", runtimeUpdates: "notify" });
		fs.writeFileSync(legacy, original);
		saveToolActivityMode("off");
		expect(JSON.parse(fs.readFileSync(resolveConfigPath(), "utf8"))).toEqual({
			permissions: "default",
			runtimeUpdates: "notify",
			toolActivity: "off",
		});
		expect(fs.readFileSync(legacy, "utf8")).toBe(original);
	});

	it("refuses to overwrite a malformed or non-object settings file", () => {
		const directory = tempDirectory("antigravity-acp-blocked-");
		const file = path.join(directory, "settings.json");
		for (const content of ["{not json", "[]", "null"]) {
			fs.writeFileSync(file, content);
			expect(() => savePermissionMode("default", file)).toThrow();
			expect(fs.readFileSync(file, "utf8")).toBe(content);
		}
		expect(fs.readdirSync(directory)).toEqual(["settings.json"]);
	});

	it("keeps the previous file and removes the temporary file when publication fails", () => {
		const directory = tempDirectory("antigravity-acp-failure-");
		const file = path.join(directory, "settings.json");
		fs.mkdirSync(file);
		expect(() => savePermissionMode("default", file)).toThrow();
		expect(fs.readdirSync(directory)).toEqual(["settings.json"]);
	});
});

describe("validators", () => {
	it("accepts the supported permission modes including auto", () => {
		for (const mode of ["default", "auto_edit", "auto", "yolo"]) {
			expect(isPermissionMode(mode)).toBe(true);
		}
		for (const mode of ["auto-edit", "plan", "accept-edits", "", undefined]) {
			expect(isPermissionMode(mode)).toBe(false);
		}
	});

	it("accepts the supported tool activity modes", () => {
		for (const mode of ["off", "compact", "full"]) expect(isToolActivityMode(mode)).toBe(true);
		expect(isToolActivityMode("verbose")).toBe(false);
	});
});
