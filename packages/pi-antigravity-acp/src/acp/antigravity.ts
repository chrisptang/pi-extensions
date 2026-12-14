import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { AntigravityAcpError } from "./errors.js";

export const PI_TOOLS_ONLY_AGENT_NAME = "pi-tools-only";

const PI_TOOLS_ONLY_AGENT_MD = `---
name: "${PI_TOOLS_ONLY_AGENT_NAME}"
description: "Pi ACP bridge agent: disables Antigravity built-in file, shell, web, and subagent tools so workspace actions go through Pi MCP tools."
mainAgent: true
inheritMcp: true
tools: []
---
Use only the Pi tools exposed by the \`pi-bridge\` MCP server via \`call_mcp_tool\`. Follow the Pi session instructions and tool schemas provided in the prompt.
`;

export interface AntigravityLaunch {
	command: string;
	args: string[];
	source: "env" | "user-bin" | "managed" | "path";
}

export interface AntigravityLaunchOptions {
	piToolsOnly?: boolean;
	env?: NodeJS.ProcessEnv;
}

/** Ensures `<home>/.gemini/config/agents/pi-tools-only/agent.md` exists so `agy acp --agent`
 * strips Antigravity's built-in tools while keeping MCP bridge tools via `inheritMcp: true`.
 * `agy` reads user agents from `<HOME>/.gemini/config/agents` rather than `GEMINI_HOME`. */
export function ensurePiToolsOnlyAgent(env: NodeJS.ProcessEnv = process.env): string {
	const home = env.HOME && env.HOME !== process.env.HOME ? env.HOME : os.homedir();
	const agentFile = path.join(
		home,
		".gemini",
		"config",
		"agents",
		PI_TOOLS_ONLY_AGENT_NAME,
		"agent.md",
	);
	try {
		if (fs.readFileSync(agentFile, "utf8") === PI_TOOLS_ONLY_AGENT_MD) {
			return PI_TOOLS_ONLY_AGENT_NAME;
		}
	} catch {
		// Create or repair below.
	}
	const dir = path.dirname(agentFile);
	fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
	const tmp = path.join(dir, `.agent.md.${process.pid}.tmp`);
	try {
		fs.writeFileSync(tmp, PI_TOOLS_ONLY_AGENT_MD, { mode: 0o600 });
		fs.renameSync(tmp, agentFile);
	} catch (error) {
		fs.rmSync(tmp, { force: true });
		throw error;
	}
	return PI_TOOLS_ONLY_AGENT_NAME;
}

// Only unwrap a plain exec forwarding "$@": a wrapper that selects another host or omits "$@"
// is left untouched. Shared with cli-quota.ts so `agy acp` detection stays consistent.
const PLAIN_AGY_ACP_WRAPPER =
	/^#!\/bin\/(?:ba)?sh\r?\nexec (?:"(\/[^"\\$`\r\n]*\/agy)"|(\/[-./\w+]+\/agy|agy)) acp "\$@"(?:\r?\n)?$/u;

export function unwrapAgyAcpWrapper(command: string): string | undefined {
	try {
		if (fs.statSync(command).size > 4096) return undefined;
		const match = PLAIN_AGY_ACP_WRAPPER.exec(fs.readFileSync(command, "utf8"));
		return match?.[1] ?? match?.[2];
	} catch {
		return undefined;
	}
}

export function resolveAntigravityAcpLaunch(
	options: AntigravityLaunchOptions = {},
): AntigravityLaunch {
	const launch = resolveBaseAntigravityAcpLaunch();
	if (
		options.piToolsOnly &&
		(launch.args[0] === "acp" || unwrapAgyAcpWrapper(launch.command) !== undefined)
	) {
		const agent = ensurePiToolsOnlyAgent(options.env);
		return { ...launch, args: [...launch.args, "--agent", agent] };
	}
	return launch;
}

function resolveBaseAntigravityAcpLaunch(): AntigravityLaunch {
	const env = process.env.AGY_ACP_BIN?.trim();
	if (env) {
		const command = expandHome(env);
		if (executable(command)) return directOrWrapper(command, "env");
	}

	// Prefer the provider's verified active release over ambient executables.
	// AGY_ACP_BIN remains the explicit opt-out for user-managed installations.
	const managedRoot = path.join(os.homedir(), ".local", "opt", "agy-acp", "current");
	for (const name of ["agy_acp_server.par", "agy_acp_server.exe"]) {
		const managed = path.join(managedRoot, name);
		if (executable(managed)) return directOrWrapper(managed, "managed");
	}

	const binDirectory = path.join(os.homedir(), ".local", "bin");
	const userBin = path.join(binDirectory, "agy_acp_server.par");
	if (executable(userBin)) return { command: userBin, args: [], source: "user-bin" };

	const searchPath = (process.env.PATH ?? "").split(path.delimiter);
	for (const directory of searchPath) {
		if (!directory) continue;
		const candidate = path.join(directory, "agy_acp_server.par");
		if (executable(candidate)) return directOrWrapper(candidate, "path");
	}

	const cliName = process.platform === "win32" ? "agy.exe" : "agy";
	for (const directory of [...searchPath, binDirectory]) {
		if (!path.isAbsolute(directory)) continue;
		const command = path.join(directory, cliName);
		if (executable(command)) {
			return { command, args: ["acp"], source: directory === binDirectory ? "user-bin" : "path" };
		}
	}

	throw new AntigravityAcpError(
		"spawn",
		"Antigravity ACP not found. Put an ACP-capable agy CLI on PATH or set AGY_ACP_BIN to an ACP server.",
	);
}

export type AntigravityAuthStatus =
	| "api-key-env"
	| "oauth-refreshable"
	| "configured-not-authenticated"
	| "corrupt"
	| "missing";

export interface AntigravityAuthHealth {
	status: AntigravityAuthStatus;
	authType?: string;
	tokenFile: boolean;
	settingsFile: boolean;
}

/** Resolves `<home>/antigravity-acp` for the given environment: `<home>` is
 * `$GEMINI_HOME` when set and non-empty, otherwise `<HOME>/.gemini`. The server
 * relocates its whole tree -- including `acp_token.json` -- under an explicit
 * `GEMINI_HOME` (an embedding host may set it per workspace), and a child
 * process can run with a different `HOME`/`GEMINI_HOME` than the one that
 * spawned it, so credential inspection must pass the child's environment. */
export function resolveAntigravityAcpDirectory(env: NodeJS.ProcessEnv = process.env): string {
	const home = effectiveHome(env);
	const geminiHome = env.GEMINI_HOME?.trim();
	const base = geminiHome ? expandHome(geminiHome, home) : path.join(home, ".gemini");
	return path.join(base, "antigravity-acp");
}

const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

/** Best-effort removal of the conversation store agy writes for one session:
 * `conversations/<id>.db`, `.db-shm`, `.db-wal` and `.meta`. Only for a session
 * this provider created and whose process has exited; any id that is not a
 * strict UUID is ignored so the path can never leave that directory. */
export function removeConversation(
	sessionId: string,
	directory = resolveAntigravityAcpDirectory(),
): void {
	if (!SESSION_ID.test(sessionId)) return;
	for (const suffix of [".db", ".db-shm", ".db-wal", ".meta"]) {
		try {
			fs.rmSync(path.join(directory, "conversations", sessionId + suffix), { force: true });
		} catch {
			// Best effort: a locked or unexpected entry stays in place.
		}
	}
}

/** Structural local health only. A network probe is required to call an OAuth
 * token valid; secret values are never returned or logged. `env` is the
 * environment whose credentials are inspected, not necessarily this process's. */
export function inspectAntigravityAuth(
	directory = resolveAntigravityAcpDirectory(),
	env: NodeJS.ProcessEnv = process.env,
): AntigravityAuthHealth {
	const tokenPath = path.join(directory, "acp_token.json");
	const settingsPath = path.join(directory, "settings.json");
	const tokenFile = regularFile(tokenPath);
	const settingsFile = regularFile(settingsPath);
	let authType: string | undefined;
	if (settingsFile) {
		try {
			const settings = JSON.parse(fs.readFileSync(settingsPath, "utf8")) as {
				auth?: { type?: unknown };
			};
			if (typeof settings.auth?.type === "string") authType = settings.auth.type;
		} catch {
			return { status: "corrupt", tokenFile, settingsFile };
		}
	}
	if (env.GEMINI_API_KEY)
		return { status: "api-key-env", authType: "gemini-api-key", tokenFile, settingsFile };
	if (tokenFile) {
		try {
			const token = JSON.parse(fs.readFileSync(tokenPath, "utf8")) as { refresh_token?: unknown };
			if (typeof token.refresh_token === "string" && token.refresh_token.length > 0) {
				return {
					status: "oauth-refreshable",
					authType: authType ?? "oauth-personal",
					tokenFile,
					settingsFile,
				};
			}
			return { status: "corrupt", ...(authType ? { authType } : {}), tokenFile, settingsFile };
		} catch {
			return { status: "corrupt", ...(authType ? { authType } : {}), tokenFile, settingsFile };
		}
	}
	if (authType)
		return { status: "configured-not-authenticated", authType, tokenFile, settingsFile };
	return { status: "missing", tokenFile, settingsFile };
}

export function clearAntigravityCredentials(directory: string): void {
	fs.rmSync(path.join(directory, "acp_token.json"), { force: true });
}

function directOrWrapper(command: string, source: AntigravityLaunch["source"]): AntigravityLaunch {
	try {
		const fd = fs.openSync(command, "r");
		const bytes = Buffer.alloc(64);
		const count = fs.readSync(fd, bytes, 0, bytes.length, 0);
		fs.closeSync(fd);
		if (bytes.subarray(0, count).toString("utf8").startsWith("#!")) {
			return { command, args: [], source };
		}
	} catch {
		// Native executable; use the server's required empty uid argument.
	}
	return { command, args: process.platform === "linux" ? ["--uid="] : [], source };
}

function executable(file: string): boolean {
	try {
		fs.accessSync(file, fs.constants.X_OK);
		return fs.statSync(file).isFile();
	} catch {
		return false;
	}
}

function regularFile(file: string): boolean {
	try {
		return fs.statSync(file).isFile();
	} catch {
		return false;
	}
}

/** The home directory a child resolves `~` and the default store against. */
function effectiveHome(env: NodeJS.ProcessEnv): string {
	return env.HOME?.trim() || os.homedir();
}

function expandHome(file: string, home = os.homedir()): string {
	return file === "~" || file.startsWith("~/") ? path.join(home, file.slice(1)) : file;
}
