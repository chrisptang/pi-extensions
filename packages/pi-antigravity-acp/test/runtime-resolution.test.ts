import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { resolveAntigravityAcpLaunch } from "../src/acp/antigravity.js";

const cli = process.platform === "win32" ? "agy.exe" : "agy";
let home: string;
let bin: string;
let onPath: string;

beforeEach(() => {
	home = fs.mkdtempSync(path.join(os.tmpdir(), "agy-lookup-"));
	bin = path.join(home, ".local", "bin");
	onPath = path.join(home, "path with spaces");
	vi.spyOn(os, "homedir").mockReturnValue(home);
	vi.stubEnv("AGY_ACP_BIN", "");
	vi.stubEnv("PATH", onPath);
});

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	fs.rmSync(home, { recursive: true, force: true });
});

function executable(dir: string, name: string): string {
	fs.mkdirSync(dir, { recursive: true });
	const file = path.join(dir, name);
	fs.writeFileSync(file, "#!/bin/sh\n", { mode: 0o700 });
	return file;
}

it("starts the installed CLI with acp, preferring PATH to the default CLI location", () => {
	const local = executable(bin, cli);
	expect(resolveAntigravityAcpLaunch()).toEqual({
		command: local,
		args: ["acp"],
		source: "user-bin",
	});
	const command = executable(onPath, cli);
	expect(resolveAntigravityAcpLaunch()).toEqual({ command, args: ["acp"], source: "path" });
});

it("prefers a standalone server even in a later PATH directory, and honors an override", () => {
	executable(onPath, cli);
	const dir = path.join(home, "standalone");
	const command = executable(dir, "agy_acp_server.par");
	vi.stubEnv("PATH", [onPath, dir].join(path.delimiter));
	expect(resolveAntigravityAcpLaunch()).toEqual({ command, args: [], source: "path" });
	const override = executable(bin, "wrapper");
	vi.stubEnv("AGY_ACP_BIN", override);
	expect(resolveAntigravityAcpLaunch()).toEqual({ command: override, args: [], source: "env" });
});

it("reports a missing runtime rather than launching a directory", () => {
	fs.mkdirSync(path.join(onPath, cli), { recursive: true });
	expect(() => resolveAntigravityAcpLaunch()).toThrow("ACP not found");
});
