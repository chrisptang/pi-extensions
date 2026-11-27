import type { AntigravityLaunch } from "./antigravity.js";
import { resolveAntigravityAcpLaunch } from "./antigravity.js";

export interface RuntimeSetupStatus {
	installed: boolean;
	launch?: AntigravityLaunch;
}

/** Reports which Antigravity ACP executable Pi would launch, without installing anything. */
export function inspectRuntimeSetup(): RuntimeSetupStatus {
	try {
		return { installed: true, launch: resolveAntigravityAcpLaunch() };
	} catch {
		return { installed: false };
	}
}

/** Throws the launch-resolution error when no Antigravity ACP executable can be found. */
export function ensureAntigravityAcpReady(): Promise<void> {
	resolveAntigravityAcpLaunch();
	return Promise.resolve();
}
