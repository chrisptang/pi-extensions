# Session Agent Protocol v1

- **Status:** Implemented process-local protocol.
- **Transport:** Pi's process-local `pi.events` bus.
- **Purpose:** Let a session agent provider advertise the active session agent name to observers (such as statuslines or footers) without extension-to-extension coupling.

## Scope

This protocol is an anonymous, synchronous push-and-query exchange between trusted Pi extensions in one process.

It does not identify provider or consumer extensions, switch agents, expose prompt bodies or file paths, or synchronize state across processes.
Absence of providers or consumers preserves standalone behavior.

The words **MUST**, **MUST NOT**, **SHOULD**, and **MAY** are normative.

## Contract

The v1 channels are:

```text
session:agent:query:v1
session:agent:changed:v1
```

The channels identify the version, so payloads do not repeat it.

```ts
interface SessionAgentQueryV1 {
	session: object;
	offer: (name: string) => void;
}

interface SessionAgentChangedV1 {
	session: object;
	name?: string;
}
```

| Field | Meaning |
| --- | --- |
| `session` | The current `ctx.sessionManager` object, compared by JavaScript identity. |
| `offer` | A synchronous callback invoked with the non-empty active agent name. |
| `name` | The active agent name, or `undefined` when no agent is active for the session. |

Unknown properties have no protocol meaning.
Conforming payloads MUST NOT include an extension name, file path, or prompt content.

## Provider behavior

A provider MUST register its `session:agent:query:v1` listener during extension factory registration.

The listener MUST be synchronous, return `void`, ignore malformed payloads without throwing, and only call `offer(name)` when `payload.session` strictly equals the provider's bound `ctx.sessionManager`, `payload.offer` is a function, and the active agent name is a non-empty string.
The provider MUST catch errors thrown by `offer`.

When a session starts, switches, or resolves its active agent, the provider MUST bind `ctx.sessionManager` and synchronously emit `session:agent:changed:v1` with `{ session, name }` (using `undefined` when no agent is active).
On `session_shutdown` for the bound session, the provider MUST clear its session binding and active agent before emitting `{ session, name: undefined }`.
The provider MUST catch errors thrown by `pi.events.emit()`.

## Consumer behavior

A consumer MUST register its `session:agent:changed:v1` listener during extension factory registration and ignore malformed payloads or events whose `session` does not strictly equal its bound `ctx.sessionManager`.

When binding a session (such as on `session_start` or `session_tree`), a consumer SHOULD emit `session:agent:query:v1` synchronously to collect any already-resolved active agent name, so behavior does not depend on extension load order.
The consumer MUST treat offered and pushed names as untrusted display text and sanitize terminal controls before rendering.
On `session_shutdown` for the bound session, the consumer MUST clear its cached agent name.
