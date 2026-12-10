---
"@chrisptang/pi-starship": minor
"@chrisptang/pi-subagents": minor
---

Show the active session agent name in `pi-starship` through a new `$agent` module included in the built-in footer layout, fed by the extension-neutral `session:agent:query:v1` / `session:agent:changed:v1` event protocol that `pi-subagents` publishes for its active main agent.
