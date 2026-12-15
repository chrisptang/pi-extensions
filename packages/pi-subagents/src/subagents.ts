import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { AgentRegistry } from "./agent-registry.js";
import { registerAgentsCommand } from "./agents-command.js";
import { type SeedResult, seedBuiltinAgents } from "./builtin-agents.js";
import { registerCompletionRenderer } from "./completion-renderer.js";
import { loadInstructionOverrides } from "./instruction-overrides.js";
import { type MainAgentDependencies, registerMainAgent } from "./main-agent.js";
import { registerSubagentsPanelCommand } from "./panel.js";
import type { SubagentRuntime } from "./runtime.js";
import { registerSimplifyCommand } from "./simplify-command.js";
import { registerSkillFork } from "./skill-fork.js";
import { registerSkillsCommand } from "./skills-command.js";
import {
	isNestedSubagent,
	registerSubagentTools,
	type SubagentToolsDependencies,
} from "./tools.js";
import { createSubagentWidgetController } from "./widget.js";

export interface SubagentsDependencies extends SubagentToolsDependencies {
	/** Injectable for tests; defaults to writing the built-ins into the Pi agent directory. */
	seedAgents?: () => SeedResult | undefined;
	mainAgent?: MainAgentDependencies;
	/** Observer for the constructed runtime, so a test can drive it directly. */
	onRuntime?: (runtime: SubagentRuntime) => void;
}

export default function subagents(
	pi: ExtensionAPI,
	dependencies: SubagentsDependencies = {},
): void {
	// A child loads the user's extensions, this one included. Registering nothing
	// there keeps the child from spawning grandchildren or adopting the main persona.
	if (isNestedSubagent()) return;
	// Seed before the first scan so a fresh install already advertises the built-ins.
	const seeded = (dependencies.seedAgents ?? seedBuiltinAgents)();
	const agents = dependencies.agents ?? new AgentRegistry();
	// Report seeding updates and errors through `/agents`.
	if (seeded) agents.noteSeed(seeded.diagnostics);

	registerCompletionRenderer(pi);
	// Loaded once and shared, so `/agents` reports exactly the text the tools got.
	const instructions = dependencies.instructions ?? loadInstructionOverrides();
	const tools = registerSubagentTools(pi, {
		...dependencies,
		agents,
		instructions,
		isCodemodeEnabled: () => mainAgent.codemodeEnabled(),
	});
	dependencies.onRuntime?.(tools.runtime);
	registerSkillsCommand(pi, tools.skills);
	registerSimplifyCommand(pi);
	registerSkillFork(pi, tools.skills, tools.startSkillJob, tools.validateSkillArgs);
	const panel = registerSubagentsPanelCommand(tools.runtime);
	pi.registerCommand(panel.name, panel.options);
	const widget = createSubagentWidgetController(tools.runtime);
	let activeSession: ExtensionContext["sessionManager"] | undefined;
	let sessionGeneration = 0;

	pi.on("session_start", async (_event, ctx) => {
		activeSession = ctx.sessionManager;
		const generation = ++sessionGeneration;
		// Definitions may have changed on disk between sessions.
		agents.reset();
		// Skills are cwd-sensitive, so the scan is rebound to the session directory.
		tools.skills.reset(ctx.cwd);
		await tools.startSession();
		if (generation !== sessionGeneration) return;
		widget.start(ctx);
	});

	// Handlers run in registration order: the main agent must resolve after the
	// `agents.reset()` above, so it reads the definitions on disk for this session.
	const mainAgent = registerMainAgent(pi, agents, dependencies.mainAgent);
	registerAgentsCommand(pi, agents, instructions, mainAgent);

	pi.on("session_shutdown", async (_event, ctx) => {
		if (ctx.sessionManager !== activeSession) return;
		sessionGeneration++;
		activeSession = undefined;
		widget.shutdown(ctx);
		await tools.shutdown();
	});
}
