import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, test, vi } from "vitest";
import { discoverPrimaryAgents } from "../src/agent-definitions.js";
import { BUILTIN_AGENTS, seedBuiltinAgents } from "../src/builtin-agents.js";

vi.mock("node:fs", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs")>();
	return {
		...actual,
		readFileSync: vi.fn(actual.readFileSync),
		renameSync: vi.fn(actual.renameSync),
		writeFileSync: vi.fn(actual.writeFileSync),
	};
});

const actualFs = await vi.importActual<typeof import("node:fs")>("node:fs");
let directory: string;
let previousAgentDir: string | undefined;

beforeEach(() => {
	directory = fs.mkdtempSync(path.join(os.tmpdir(), "pi-subagents-seed-"));
	previousAgentDir = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = directory;
});

afterEach(() => {
	vi.mocked(fs.readFileSync).mockReset();
	vi.mocked(fs.renameSync).mockReset();
	vi.mocked(fs.writeFileSync).mockReset();
	if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
	fs.rmSync(directory, { recursive: true, force: true });
});

function sha256(bytes: string | Buffer): string {
	return createHash("sha256").update(bytes).digest("hex");
}

function explorerPaths() {
	const target = path.join(directory, "agents");
	return {
		target,
		explorer: path.join(target, "explorer.md"),
		baseline: path.join(target, ".explorer.md.sha256"),
	};
}

function shippedExplorer(): string {
	const explorer = BUILTIN_AGENTS.find((agent) => agent.name === "explorer");
	assert.ok(explorer);
	return explorer.content;
}

test("seeds the built-in definitions and parses them back", () => {
	const target = path.join(directory, "agents");
	const result = seedBuiltinAgents(target);
	assert.deepEqual(result.diagnostics, []);
	assert.deepEqual(result.updated, []);
	assert.deepEqual(
		result.created.map((file) => path.basename(file)),
		["explorer.md", "builder.md", "architect.md"],
	);
	for (const agent of BUILTIN_AGENTS) {
		const file = path.join(target, `${agent.name}.md`);
		const baseline = path.join(target, `.${agent.name}.md.sha256`);
		assert.equal(fs.readFileSync(baseline, "utf8").trim(), sha256(fs.readFileSync(file)));
	}

	const { agents, diagnostics } = discoverPrimaryAgents();
	assert.deepEqual(diagnostics, []);
	assert.deepEqual([...agents.keys()].sort(), ["architect", "builder", "explorer"]);
	const explorer = agents.get("explorer");
	assert.equal(explorer?.model, "haiku");
	// Declared as `effort`, the Claude Code spelling, and read as the thinking level.
	assert.equal(explorer?.thinkingLevel, "low");
	assert.deepEqual(explorer?.tools, ["read", "grep", "find", "ls", "bash"]);
	assert.equal(explorer?.origin, "pi");
	assert.ok(explorer?.body.startsWith("You are a read-only codebase explorer."));
	const builder = agents.get("builder");
	assert.equal(builder?.model, "sonnet");
	assert.ok(builder?.tools.includes("edit"));
	assert.match(builder?.description ?? "", /complete available spec, task list, and goal/u);
	assert.match(builder?.description ?? "", /preferably as local files/u);
	assert.match(builder?.body ?? "", /goal in full before editing; continue reading/u);
	assert.match(builder?.body ?? "", /context is missing, unreadable, or contradictory, stop/u);
	assert.match(builder?.body ?? "", /Do not update shared task or goal status unless explicitly/u);
	// The architect describes the main session: no child model, no child tools.
	const architect = agents.get("architect");
	assert.equal(architect?.role, "main");
	assert.equal(architect?.model, undefined);
	assert.equal(architect?.thinkingLevel, undefined);
	assert.ok(architect?.body.includes("`explorer`") && architect.body.includes("`builder`"));
	// The delegation rules the explorer depends on to receive a bounded task.
	assert.match(architect?.body ?? "", /One explorer answers one question/u);
	assert.match(architect?.body ?? "", /Never send explorer to compare designs/u);
	assert.match(architect?.body ?? "", /The completion condition/u);
	assert.match(architect?.body ?? "", /complete available spec, task list, and goal/u);
	assert.match(architect?.body ?? "", /Prefer local file paths and require full reading/u);
	assert.match(architect?.body ?? "", /Do not create documents solely for delegation/u);
	assert.match(architect?.body ?? "", /Global context does not expand ownership/u);
	assert.doesNotMatch(architect?.body ?? "", /paste the relevant Design and Task text/u);
	assert.equal(explorer?.role, "subagent");
});

test("preserves all edited built-ins and their pristine baselines", () => {
	const { target } = explorerPaths();
	seedBuiltinAgents(target);
	for (const agent of BUILTIN_AGENTS) {
		fs.appendFileSync(path.join(target, `${agent.name}.md`), "\nMy customization.\n");
	}

	assert.deepEqual(seedBuiltinAgents(target), { created: [], updated: [], diagnostics: [] });
	for (const agent of BUILTIN_AGENTS) {
		const file = path.join(target, `${agent.name}.md`);
		const baseline = path.join(target, `.${agent.name}.md.sha256`);
		assert.equal(fs.readFileSync(file, "utf8"), `${agent.content}\nMy customization.\n`);
		assert.equal(fs.readFileSync(baseline, "utf8").trim(), sha256(agent.content));
	}
	assert.ok(fs.readdirSync(target).every((name) => !name.endsWith(".bak")));
});

test("preserves a legacy built-in with unknown provenance", () => {
	const { target, explorer, baseline } = explorerPaths();
	fs.mkdirSync(target);
	const previous = "An older version with no baseline.";
	fs.writeFileSync(explorer, previous);

	const result = seedBuiltinAgents(target);
	assert.deepEqual(result.updated, []);
	assert.deepEqual(result.diagnostics, []);
	assert.equal(fs.readFileSync(explorer, "utf8"), previous);
	assert.ok(!fs.existsSync(baseline));
});

test("claims a byte-identical legacy file without rewriting it", () => {
	const { target, explorer, baseline } = explorerPaths();
	fs.mkdirSync(target);
	fs.writeFileSync(explorer, shippedExplorer());
	fs.utimesSync(explorer, 1, 1);
	const before = fs.statSync(explorer);

	const result = seedBuiltinAgents(target);
	assert.deepEqual(result.updated, []);
	assert.deepEqual(result.diagnostics, []);
	assert.equal(fs.statSync(explorer).mtimeMs, before.mtimeMs);
	assert.equal(fs.statSync(explorer).ino, before.ino);
	assert.equal(fs.readFileSync(baseline, "utf8").trim(), sha256(shippedExplorer()));
});

test("updates two pristine prior versions and leaves the historical backup alone", () => {
	const { target, explorer, baseline } = explorerPaths();
	fs.mkdirSync(target);
	const backup = `${explorer}.bak`;
	fs.writeFileSync(backup, "A historical user edit.");
	fs.utimesSync(backup, 1, 1);
	const backupMtime = fs.statSync(backup).mtimeMs;

	// Model each upgrade with the installed pair from a prior release.
	for (const previous of ["Pristine first release.", "Pristine second release."]) {
		fs.writeFileSync(explorer, previous);
		fs.writeFileSync(baseline, `${sha256(previous)}\n`);

		const result = seedBuiltinAgents(target);
		assert.deepEqual(result.updated, [explorer]);
		assert.equal(fs.readFileSync(explorer, "utf8"), shippedExplorer());
		assert.equal(fs.readFileSync(baseline, "utf8").trim(), sha256(shippedExplorer()));
		assert.equal(result.diagnostics.length, 1);
		assert.match(result.diagnostics[0] ?? "", /Updated built-in agent .*explorer\.md/u);
		assert.equal(fs.readFileSync(backup, "utf8"), "A historical user edit.");
		assert.equal(fs.statSync(backup).mtimeMs, backupMtime);
	}
});

test("a historical backup is never loaded as a definition", () => {
	const { target, explorer } = explorerPaths();
	seedBuiltinAgents(target);
	fs.writeFileSync(`${explorer}.bak`, "---\nname: backup\n---\n\nMine.");

	const { agents, diagnostics } = discoverPrimaryAgents();
	assert.deepEqual(diagnostics, []);
	assert.deepEqual([...agents.keys()].sort(), ["architect", "builder", "explorer"]);
});

test("recreates a missing definition with a stale baseline", () => {
	const { target, explorer, baseline } = explorerPaths();
	seedBuiltinAgents(target);
	fs.unlinkSync(explorer);
	fs.writeFileSync(baseline, `${sha256("Prior release.")}\n`);

	const result = seedBuiltinAgents(target);
	assert.deepEqual(result, { created: [explorer], updated: [], diagnostics: [] });
	assert.equal(fs.readFileSync(explorer, "utf8"), shippedExplorer());
	assert.equal(fs.readFileSync(baseline, "utf8").trim(), sha256(shippedExplorer()));
});

test("an exclusive create does not overwrite a concurrently created definition", () => {
	const { target, explorer, baseline } = explorerPaths();
	vi.mocked(fs.writeFileSync).mockImplementation((file, data, options) => {
		if (file === explorer) actualFs.writeFileSync(file, "Concurrent user file.", { flag: "wx" });
		actualFs.writeFileSync(file, data, options);
	});

	const result = seedBuiltinAgents(target);
	assert.ok(!result.created.includes(explorer));
	assert.deepEqual(result.updated, []);
	assert.match(result.diagnostics.join("\n"), /EEXIST.*explorer\.md/u);
	assert.equal(fs.readFileSync(explorer, "utf8"), "Concurrent user file.");
	assert.ok(!fs.existsSync(baseline));
});

test("a malformed baseline does not authorize an update", () => {
	const { target, explorer, baseline } = explorerPaths();
	seedBuiltinAgents(target);
	const previous = "A definition whose baseline cannot be trusted.";
	fs.writeFileSync(explorer, previous);
	fs.writeFileSync(baseline, "invalid checksum");

	const result = seedBuiltinAgents(target);
	assert.deepEqual(result.updated, []);
	assert.equal(fs.readFileSync(explorer, "utf8"), previous);
	assert.equal(fs.readFileSync(baseline, "utf8"), "invalid checksum");
	assert.equal(result.diagnostics.length, 1);
	assert.ok(result.diagnostics[0]?.includes(baseline));
});

test.each(["explorer.md", ".explorer.md.sha256"])(
	"keeps both files if reading %s fails",
	(name) => {
		const { target, explorer, baseline } = explorerPaths();
		seedBuiltinAgents(target);
		const previous = "Pristine prior release.";
		const previousDigest = `${sha256(previous)}\n`;
		fs.writeFileSync(explorer, previous);
		fs.writeFileSync(baseline, previousDigest);
		vi.mocked(fs.readFileSync).mockImplementation((file, options) => {
			if (file === path.join(target, name)) {
				throw Object.assign(new Error(`EACCES: ${file}`), { code: "EACCES" });
			}
			return actualFs.readFileSync(file, options);
		});

		const result = seedBuiltinAgents(target);
		assert.deepEqual(result.created, []);
		assert.deepEqual(result.updated, []);
		assert.match(result.diagnostics.join("\n"), /EACCES/u);
		assert.equal(actualFs.readFileSync(explorer, "utf8"), previous);
		assert.equal(actualFs.readFileSync(baseline, "utf8"), previousDigest);
	},
);

test.each(["explorer.md", ".explorer.md.sha256"])(
	"keeps both files if replacing %s fails",
	(name) => {
		const { target, explorer, baseline } = explorerPaths();
		seedBuiltinAgents(target);
		const previous = "Pristine prior release.";
		const previousDigest = `${sha256(previous)}\n`;
		fs.writeFileSync(explorer, previous);
		fs.writeFileSync(baseline, previousDigest);
		const files = fs.readdirSync(target);
		vi.mocked(fs.renameSync).mockImplementation((from, to) => {
			if (to === path.join(target, name)) throw new Error(`Cannot rename to ${to}`);
			actualFs.renameSync(from, to);
		});

		const result = seedBuiltinAgents(target);
		assert.deepEqual(result.updated, []);
		assert.match(result.diagnostics.join("\n"), /Cannot rename to/u);
		assert.equal(fs.readFileSync(explorer, "utf8"), previous);
		assert.equal(fs.readFileSync(baseline, "utf8"), previousDigest);
		assert.deepEqual(fs.readdirSync(target), files);
	},
);

test("keeps an edit made while preparing an upgrade", () => {
	const { target, explorer, baseline } = explorerPaths();
	seedBuiltinAgents(target);
	const previous = "Pristine prior release.";
	const previousDigest = `${sha256(previous)}\n`;
	fs.writeFileSync(explorer, previous);
	fs.writeFileSync(baseline, previousDigest);
	vi.mocked(fs.renameSync).mockImplementation((from, to) => {
		actualFs.renameSync(from, to);
		if (to === baseline) actualFs.writeFileSync(explorer, "Concurrent user edit.");
	});

	const result = seedBuiltinAgents(target);
	assert.deepEqual(result.updated, []);
	assert.match(result.diagnostics.join("\n"), /File changed during seeding/u);
	assert.equal(fs.readFileSync(explorer, "utf8"), "Concurrent user edit.");
	assert.equal(fs.readFileSync(baseline, "utf8"), previousDigest);
});

test("also preserves edits when the configured agents directory is a symlink", () => {
	const { target } = explorerPaths();
	const shared = path.join(directory, "shared");
	fs.mkdirSync(shared);
	fs.symlinkSync(shared, target, "dir");

	fs.writeFileSync(path.join(shared, "architect.md"), "My architect.");
	const result = seedBuiltinAgents(target);
	assert.deepEqual(
		result.created.map((file) => path.basename(file)),
		["explorer.md", "builder.md"],
	);
	assert.deepEqual(result.updated, []);
	assert.deepEqual(result.diagnostics, []);
	assert.equal(fs.readFileSync(path.join(shared, "architect.md"), "utf8"), "My architect.");
});

test.each(["explorer.md", ".explorer.md.sha256"])(
	"preserves live and dangling links at %s",
	(name) => {
		const { target, explorer, baseline } = explorerPaths();
		const link = path.join(target, name);
		const linkedFile = path.join(directory, "shared");
		const previous = "Pristine prior release.";
		fs.mkdirSync(target);
		fs.writeFileSync(link === explorer ? linkedFile : explorer, previous);
		fs.writeFileSync(link === baseline ? linkedFile : baseline, `${sha256(previous)}\n`);
		const before = fs.readFileSync(linkedFile, "utf8");
		fs.symlinkSync(linkedFile, link);

		const live = seedBuiltinAgents(target);
		assert.deepEqual(live.updated, []);
		assert.equal(fs.readlinkSync(link), linkedFile);
		assert.equal(fs.readFileSync(linkedFile, "utf8"), before);
		if (link === baseline) assert.equal(fs.readFileSync(explorer, "utf8"), previous);

		fs.unlinkSync(linkedFile);
		const dangling = seedBuiltinAgents(target);
		assert.deepEqual(dangling.created, []);
		assert.deepEqual(dangling.updated, []);
		assert.equal(fs.readlinkSync(link), linkedFile);
		assert.ok(!fs.existsSync(linkedFile));
		if (link === baseline) assert.equal(fs.readFileSync(explorer, "utf8"), previous);
	},
);

test("rewrites neither definitions nor baselines when already current", () => {
	const { target } = explorerPaths();
	seedBuiltinAgents(target);
	const files = fs.readdirSync(target).map((name) => path.join(target, name));
	assert.equal(files.length, BUILTIN_AGENTS.length * 2);
	const mtimes = files.map((file) => {
		fs.utimesSync(file, 1, 1);
		return fs.statSync(file).mtimeMs;
	});

	assert.deepEqual(seedBuiltinAgents(target), { created: [], updated: [], diagnostics: [] });
	assert.deepEqual(
		files.map((file) => fs.statSync(file).mtimeMs),
		mtimes,
	);
});

test("reports a diagnostic instead of throwing when the directory is unwritable", () => {
	const target = path.join(directory, "agents");
	fs.writeFileSync(target, "not a directory");
	const result = seedBuiltinAgents(target);
	assert.deepEqual(result.created, []);
	assert.deepEqual(result.updated, []);
	assert.equal(result.diagnostics.length, 1);
	assert.match(result.diagnostics[0] ?? "", /Cannot create agent directory/);
});

test("every built-in name is a valid lookup name", () => {
	for (const agent of BUILTIN_AGENTS) {
		assert.match(agent.name, /^[a-z0-9][a-z0-9_-]*$/);
		assert.ok(agent.content.startsWith("---\n"));
	}
});
