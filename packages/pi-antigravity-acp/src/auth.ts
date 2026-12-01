import { createHash, randomUUID } from "node:crypto";

import fs from "node:fs";
import path from "node:path";
import { inspectAntigravityAuth } from "./acp/antigravity.js";
import { providerAcpDirectory } from "./acp/credential-storage.js";
import { resolveConfigRoot } from "./config.js";
import { MANAGED_AUTH_MARKER } from "./constants.js";

export function newGoogleLoginMarker(): string {
	return `${MANAGED_AUTH_MARKER}:${randomUUID()}`;
}

export function isGoogleLoginMarker(value: string): boolean {
	return value.startsWith(`${MANAGED_AUTH_MARKER}:`);
}

// agy owns its Google credentials; this file only links a verified login to this Pi profile.
function cliLinkPath(): string {
	return path.join(resolveConfigRoot(), "agy-login");
}

export function readCliLogin(): string | undefined {
	try {
		const marker = fs.readFileSync(cliLinkPath(), "utf8");
		return marker.startsWith(`${MANAGED_AUTH_MARKER}:agy:`) ? marker : undefined;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw error;
	}
}

export function linkCliLogin(): string {
	const marker = `${MANAGED_AUTH_MARKER}:agy:${randomUUID()}`;
	const file = cliLinkPath();
	const temporary = `${file}.${randomUUID()}`;
	try {
		fs.writeFileSync(temporary, marker, { mode: 0o600, flag: "wx" });
		fs.renameSync(temporary, file);
	} finally {
		fs.rmSync(temporary, { force: true });
	}
	return marker;
}

export function unlinkCliLogin(): void {
	fs.rmSync(cliLinkPath(), { force: true });
}

export function hasSavedGoogleLogin(marker?: string): boolean {
	if (marker?.startsWith(`${MANAGED_AUTH_MARKER}:agy:`)) return readCliLogin() === marker;
	return inspectAntigravityAuth(providerAcpDirectory(), {}).status === "oauth-refreshable";
}

export function credentialIdentity(apiKey: string | undefined): string {
	if (!apiKey) return "ambient";
	if (isGoogleLoginMarker(apiKey)) return apiKey;
	return `api-key:${createHash("sha256").update(apiKey).digest("hex")}`;
}
