---
"@chrisptang/pi-subagents": minor
---

Load the user's configured extensions in subagent children so extension providers such as `antigravity-acp` work there. The exact tool allowlist still keeps extension tools away from children, this extension registers nothing inside a child, MCP stays disabled, and extension dialogs in a child are cancelled immediately.
