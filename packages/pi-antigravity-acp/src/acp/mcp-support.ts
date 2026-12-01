interface InitializeLike {
	agentCapabilities?:
		| { mcpCapabilities?: { http?: boolean } | null | undefined }
		| null
		| undefined;
	agentInfo?: { name?: string } | null | undefined;
}

// `agy acp` (1.5.18) accepts HTTP MCP servers in session/new but omits mcpCapabilities from
// initialize. Trust that build by identity; any server that does advertise capabilities is believed.
const AGY_CLI_ACP_NAME = "Antigravity ACP Server";

export function isAgyCli(initialize: InitializeLike): boolean {
	return initialize.agentInfo?.name === AGY_CLI_ACP_NAME;
}

export function supportsMcpHttp(initialize: InitializeLike): boolean {
	const capabilities = initialize.agentCapabilities?.mcpCapabilities;
	if (capabilities !== undefined && capabilities !== null) return capabilities.http === true;
	return isAgyCli(initialize);
}
