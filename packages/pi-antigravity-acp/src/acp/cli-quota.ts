import { execFile } from "node:child_process";
import fs from "node:fs";
import { promisify } from "node:util";
import { z } from "zod";
import { resolveAntigravityAcpLaunch } from "./antigravity.js";
import { providerAcpEnvironment } from "./credential-storage.js";
import { AntigravityAcpError, abortError } from "./errors.js";
import {
	applyDefaultTlsEnvironment,
	resolveNodeBinary,
	resolveSupervisorEntry,
} from "./process.js";
import { applyAcpProxyEnvironment } from "./proxy.js";
import type { AntigravityQuotaSnapshot } from "./usage-quota.js";

const bucket = z.object({
	window: z.string().optional(),
	name: z.string().optional(),
	disabled: z.boolean().optional(),
	remaining_fraction: z.number().min(0).max(1).optional(),
	reset_time: z.iso.datetime({ offset: true }).optional(),
});
const report = z.object({
	status: z.literal("SUCCESS"),
	num_turns: z.literal(0),
	command: z.object({
		name: z.literal("usage"),
		data: z.object({
			groups: z.array(z.object({ name: z.string(), buckets: z.array(bucket).nullish() })).min(1),
		}),
	}),
});

// Only unwrap a plain exec: a wrapper that selects another profile or host must not report
// the local CLI account's quota. Never evaluate the wrapper or guess another binary on PATH.
const plainWrapper =
	/^#!\/bin\/(?:ba)?sh\r?\nexec (?:"(\/[^"\\$`\r\n]*\/agy)"|(\/[-./\w+]+\/agy|agy)) acp "\$@"(?:\r?\n)?$/u;

export async function readCliQuota(
	cwd: string,
	signal: AbortSignal,
	timeout: number,
): Promise<AntigravityQuotaSnapshot> {
	const { command, args } = resolveAntigravityAcpLaunch();
	let binary = command;
	if (args[0] !== "acp") {
		const wrapper =
			fs.statSync(command).size <= 4096 && plainWrapper.exec(fs.readFileSync(command, "utf8"));
		if (!wrapper)
			throw new AntigravityAcpError(
				"spawn",
				"Cannot identify agy in this ACP launcher. Run agy --print /usage with the same CLI profile.",
			);
		binary = wrapper[1] ?? wrapper[2];
	}

	const env = applyDefaultTlsEnvironment(applyAcpProxyEnvironment(providerAcpEnvironment()));
	delete env.GEMINI_API_KEY;
	const { stdout } = await promisify(execFile)(
		resolveNodeBinary(env.NODE, env),
		[resolveSupervisorEntry(), "--command", binary, "--print", "/usage", "--output-format", "json"],
		{ cwd, env, signal, timeout, maxBuffer: 256 * 1024, encoding: "utf8" },
	).catch((error: NodeJS.ErrnoException & { killed?: boolean }) => {
		if (signal.aborted) throw abortError();
		if (error.killed)
			throw new AntigravityAcpError("timeout", `agy /usage timed out after ${timeout}ms`);
		throw new AntigravityAcpError(
			"process_exit",
			`agy /usage failed (${error.code ?? "unknown exit"}); run agy --print /usage to check CLI sign-in.`,
		);
	});
	let json: unknown;
	try {
		json = JSON.parse(stdout);
	} catch {
		throw new AntigravityAcpError("protocol", "agy /usage returned invalid JSON");
	}
	const result = report.safeParse(json);
	if (!result.success)
		throw new AntigravityAcpError("protocol", "agy /usage returned no valid quota report");
	return {
		at: Date.now(),
		groups: result.data.command.data.groups.map((group) => ({
			displayName: group.name,
			buckets: (group.buckets ?? []).flatMap((b) => {
				const window = b.window || b.name;
				return !b.disabled && b.remaining_fraction !== undefined && window
					? [
							{
								window,
								remainingFraction: b.remaining_fraction,
								...(b.reset_time ? { resetTime: b.reset_time } : {}),
							},
						]
					: [];
			}),
		})),
	};
}
