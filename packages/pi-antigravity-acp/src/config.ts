import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { getAgentDir } from "@earendil-works/pi-coding-agent";

export type PermissionMode = "default" | "auto_edit" | "auto" | "yolo";
export type ToolActivityMode = "off" | "compact" | "full";

export interface AntigravityAcpConfig {
	permissions: PermissionMode;
	toolActivity: ToolActivityMode;
	nativeWorkflows: boolean;
	piToolsOnly: boolean;
}

export function resolvePiAgentDir(): string {
	return getAgentDir();
}

export function resolveConfigRoot(): string {
	return path.join(resolvePiAgentDir(), "antigravity-acp-provider");
}

// agy writes files (skills/system/…) into the cwd of a session. Sessions that only read
// models, quota or auth use this folder, so they do not write into the user's workspace.
export function resolveUtilityCwd(): string {
	const dir = path.join(resolveConfigRoot(), "utility-cwd");
	fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
	return dir;
}

/** Canonical settings file, named after the unscoped package: `<agentDir>/pi-antigravity-acp.json`. */
export function resolveConfigPath(): string {
	return path.join(resolvePiAgentDir(), "pi-antigravity-acp.json");
}

/** Settings file used before the package moved into this repository; read-only fallback. */
export function resolveLegacyConfigPath(): string {
	return path.join(resolveConfigRoot(), "config.json");
}

const DEFAULTS: AntigravityAcpConfig = {
	permissions: "yolo",
	toolActivity: "compact",
	nativeWorkflows: false,
	piToolsOnly: true,
};

function readSettingsObject(file: string): Record<string, unknown> | undefined {
	let text: string;
	try {
		text = fs.readFileSync(file, "utf8");
	} catch {
		return undefined;
	}
	const parsed: unknown = JSON.parse(text);
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
		throw new Error(`${file} must contain a JSON object`);
	}
	return parsed as Record<string, unknown>;
}

/**
 * Loads effective settings without side effects. A missing canonical file falls back to the legacy
 * file, then to defaults. Malformed or invalid values use defaults; they are never rewritten here.
 */
export function loadConfig(file = resolveConfigPath()): AntigravityAcpConfig {
	for (const candidate of file === resolveConfigPath()
		? [file, resolveLegacyConfigPath()]
		: [file]) {
		let parsed: Record<string, unknown> | undefined;
		try {
			parsed = readSettingsObject(candidate);
		} catch {
			return { ...DEFAULTS };
		}
		if (!parsed) continue;
		return {
			permissions: isPermissionMode(parsed.permissions) ? parsed.permissions : DEFAULTS.permissions,
			toolActivity: isToolActivityMode(parsed.toolActivity)
				? parsed.toolActivity
				: DEFAULTS.toolActivity,
			nativeWorkflows: parsed.nativeWorkflows === true,
			piToolsOnly:
				typeof parsed.piToolsOnly === "boolean" ? parsed.piToolsOnly : DEFAULTS.piToolsOnly,
		};
	}
	return { ...DEFAULTS };
}

export function savePermissionMode(mode: PermissionMode, file = resolveConfigPath()): void {
	writeSettings(file, { permissions: mode });
}

export function saveToolActivityMode(mode: ToolActivityMode, file = resolveConfigPath()): void {
	writeSettings(file, { toolActivity: mode });
}

export function savePiToolsOnly(enabled: boolean, file = resolveConfigPath()): void {
	writeSettings(file, { piToolsOnly: enabled });
}

/**
 * Merges owned fields into the latest valid document and publishes it atomically. Unknown fields are
 * preserved; a malformed existing file blocks the write instead of being replaced.
 */
function writeSettings(file: string, changes: Partial<AntigravityAcpConfig>): void {
	const current = readSettingsObject(file) ?? readLegacyFallback(file) ?? {};
	const directory = path.dirname(file);
	fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
	const temporary = path.join(directory, `.${path.basename(file)}.${process.pid}.tmp`);
	try {
		fs.writeFileSync(temporary, `${JSON.stringify({ ...current, ...changes }, null, 2)}\n`, {
			mode: 0o600,
		});
		fs.renameSync(temporary, file);
	} catch (error) {
		fs.rmSync(temporary, { force: true });
		throw error;
	}
}

function readLegacyFallback(file: string): Record<string, unknown> | undefined {
	if (file !== resolveConfigPath()) return undefined;
	try {
		return readSettingsObject(resolveLegacyConfigPath());
	} catch {
		return undefined;
	}
}

export function isPermissionMode(value: unknown): value is PermissionMode {
	return value === "default" || value === "auto_edit" || value === "auto" || value === "yolo";
}

export function isToolActivityMode(value: unknown): value is ToolActivityMode {
	return value === "off" || value === "compact" || value === "full";
}

export function permissionModeLabel(mode: PermissionMode): string {
	if (mode === "auto_edit") return "auto-edit";
	return mode;
}
