import { describe, expect, it } from "vitest";

import { supportsMcpHttp } from "../src/acp/mcp-support.js";

describe("MCP over HTTP detection", () => {
	it("believes an advertised capability", () => {
		expect(supportsMcpHttp({ agentCapabilities: { mcpCapabilities: { http: true } } })).toBe(true);
		expect(supportsMcpHttp({ agentCapabilities: { mcpCapabilities: { http: false } } })).toBe(
			false,
		);
		expect(supportsMcpHttp({ agentCapabilities: { mcpCapabilities: {} } })).toBe(false);
	});

	it("does not let the agent identity override an explicit capability", () => {
		expect(
			supportsMcpHttp({
				agentCapabilities: { mcpCapabilities: { http: false } },
				agentInfo: { name: "Antigravity ACP Server" },
			}),
		).toBe(false);
	});

	it("trusts the agy CLI server that omits capabilities", () => {
		expect(supportsMcpHttp({ agentInfo: { name: "Antigravity ACP Server" } })).toBe(true);
		expect(
			supportsMcpHttp({ agentCapabilities: null, agentInfo: { name: "Antigravity ACP Server" } }),
		).toBe(true);
	});

	it("keeps other agents without capabilities unsupported", () => {
		expect(supportsMcpHttp({})).toBe(false);
		expect(supportsMcpHttp({ agentInfo: { name: "antigravity-acp" } })).toBe(false);
		expect(supportsMcpHttp({ agentInfo: null })).toBe(false);
	});
});
