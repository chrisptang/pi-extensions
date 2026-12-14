import type { Provider } from "@earendil-works/pi-ai";

import { loadConfig } from "./config.js";
import { PACKAGE_VERSION } from "./constants.js";
import { createAntigravityProvider } from "./provider.js";
import { type AntigravityConnectionFactory, AntigravityRuntime } from "./runtime.js";

export interface SharedRuntime {
	runtime: AntigravityRuntime;
	provider: Provider<"antigravity-acp">;
	refs: number;
	version: string;
}

// Pi loads every extension instance without a module cache, so the record lives on globalThis.
const KEY = Symbol.for("pi-antigravity-acp:runtime");
const slots = globalThis as unknown as Record<symbol, SharedRuntime | undefined>;

export function acquireSharedRuntime(
	connectionFactory?: AntigravityConnectionFactory,
): SharedRuntime {
	let shared = slots[KEY];
	if (shared?.version !== PACKAGE_VERSION) {
		// A different package version never shares; an unreferenced old stack would otherwise leak.
		if (shared && shared.refs === 0) void shared.runtime.close();
		const config = loadConfig();
		const runtime = new AntigravityRuntime(connectionFactory, config.permissions, undefined, {
			toolActivityMode: config.toolActivity,
			piToolsOnly: config.piToolsOnly,
		});
		shared = {
			runtime,
			provider: createAntigravityProvider(runtime).provider,
			refs: 0,
			version: PACKAGE_VERSION,
		};
		slots[KEY] = shared;
	}
	shared.refs += 1;
	return shared;
}

// Keep the provider for session replacements; quit and explicit reload retire the last owner's instance.
export async function releaseSharedRuntime(shared: SharedRuntime, reason: string): Promise<void> {
	shared.refs = Math.max(0, shared.refs - 1);
	if (shared.refs > 0 || (reason !== "quit" && reason !== "reload")) return;
	if (slots[KEY] === shared) delete slots[KEY];
	await shared.runtime.close();
}
