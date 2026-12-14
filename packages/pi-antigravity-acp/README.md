# 🛰️ pi-antigravity-acp — Google Antigravity as a Pi Provider

[![npm](https://img.shields.io/npm/v/@chrisptang/pi-antigravity-acp)](https://www.npmjs.com/package/@chrisptang/pi-antigravity-acp) [![Pi extension](https://img.shields.io/badge/Pi-extension-blue)](https://pi.dev) [![License: MIT](https://img.shields.io/badge/license-MIT-green.svg)](./LICENSE)

Runs Google Antigravity through its Agent Client Protocol (ACP) server and exposes its models to Pi as the `antigravity-acp` provider, with Pi tools bridged in and permission modes enforced.

This package is a local, repository-owned port of [zacbemis/pi-antigravity-acp-provider](https://github.com/zacbemis/pi-antigravity-acp-provider) (MIT). It is private and not published to npm.

## ✨ Features

- Registers the `antigravity-acp` provider; `/login antigravity-acp` signs in with Google and models are discovered from the server.
- Bridges Pi tools to Antigravity through a local MCP-over-HTTP server and routes permission prompts to Pi's UI.
- Supports the permission modes `default`, `auto_edit`, `auto`, and `yolo`, and refuses to prompt unless the server confirms the requested mode.
- Resolves modes by the ids the server advertises, so `auto_edit` also matches `accept-edits` and `auto` matches `auto`.
- Treats the `agy acp` server (1.5.18) as MCP-over-HTTP capable even though it omits `mcpCapabilities`.
- Keeps Antigravity sessions warm, resumes them after restarts, and reports quota, usage, and process health.

## 📦 Install

This package is not published. Load it from a checkout by adding its path to the `packages` array of `~/.pi/agent/settings.json`, replacing `npm:pi-antigravity-acp-provider` if you used the upstream package:

```json
{ "packages": ["/path/to/pi-extensions/packages/pi-antigravity-acp"] }
```

Try it for one run from the repository root:

```bash
pi -e ./packages/pi-antigravity-acp
```

The package declares `src/index.ts` and has no build step. If your installed `agy` supports `agy acp`, Pi can use it directly. No separate ACP installation or wrapper is needed. See [Runtime selection](#runtime-selection) for the lookup order. Pi extensions run with the Pi process's user permissions, so load only trusted code.

## 🚀 Quick start

1. Make sure an Antigravity ACP executable is available (see [Runtime selection](#runtime-selection)).
2. Run `/agy-acp setup` and follow the prompts, or run `/login antigravity-acp` directly.
3. Pick an `antigravity-acp` model with `/model`.
4. Run `/agy-acp doctor` to inspect the runtime, authentication, permission mode, and sessions.

## 💬 Commands

Use `/agy-acp [route]` in place of `/antigravity-acp` or `/gemini-acp`. With no route it runs `doctor`. Unknown routes are rejected with a usage message, and routes complete with Tab.

| Route | Purpose |
| --- | --- |
| `setup` (`qualify`) | Check the runtime, validate sign-in, discover models, and choose the default permission mode |
| `doctor [--verbose]` (`status`) | Show the selected runtime, authentication, permission mode, active sessions, and omitted Pi tools |
| `quota` | Show live Antigravity quota and token totals since the provider was loaded |
| `logout` (`account`, `switch-account`) | Clear this profile's Google login and saved ACP sessions |
| `permissions [default\|auto-edit\|auto\|yolo]` | Set the permission mode; no value opens a selector |
| `tool-activity [off\|compact\|full]` | Choose how Antigravity tool progress is shown; no value opens a selector |
| `tools [pi-only\|all]` | Disable Antigravity built-in tools (`pi-only`, default) or allow all tools (`all`); resets warm sessions |

For `quota`, the standalone ACP server handles `/usage` directly. With `agy acp`, the extension runs `agy --print /usage --output-format json` for the CLI login, without a model turn. It uses the discovered `agy` executable directly and also recognizes plain `sh`/`bash` launchers containing only `exec agy acp "$@"` (or a literal absolute path to `agy`). For custom launchers, run `/usage` in the matching CLI profile. CLI account limits are unavailable for API-key authentication.

Routes that open a selector need a UI; pass the value explicitly in print or JSON mode.

## ⚙️ Settings

Settings live in `~/.pi/agent/pi-antigravity-acp.json` (the Pi agent directory), are created on the first explicit save, and are edited with `/agy-acp permissions` and `/agy-acp tool-activity` or by hand.

```json
{ "permissions": "yolo", "toolActivity": "compact", "nativeWorkflows": false, "piToolsOnly": true }
```

- `permissions`: `default`, `auto_edit`, `auto`, or `yolo` (default `yolo`).
- `toolActivity`: `off`, `compact`, or `full` (default `compact`).
- `nativeWorkflows`: opt-in for Antigravity workflows; only `true` enables it.
- `piToolsOnly`: disable Antigravity built-in file, shell, web, and subagent tools by launching `agy acp --agent pi-tools-only` and inlining `pi-bridge` MCP tool schemas (default `true`). Changing it via `/agy-acp tools` invalidates existing warm sessions.

A missing file means defaults. Invalid values fall back to defaults, and a malformed file blocks saves instead of being overwritten. Unknown fields are preserved. Writes are atomic and private (`0600`). If the file does not exist, the previous provider file `~/.pi/agent/antigravity-acp-provider/config.json` is read as a fallback and never modified.

With `agy acp`, Pi uses the Google account managed by `agy`. Login checks that a fresh ACP process can open a session without signing in again. Pi stores a profile-local link, not the Google token. `/agy-acp logout` removes the link without signing `agy` out. To switch accounts, switch in `agy` and run `/login antigravity-acp` again.

With the standalone ACP server, credentials, saved sessions, and the Antigravity home stay under `~/.pi/agent/antigravity-acp-provider/`, so an existing login keeps working. Session-affecting changes apply to the next turn; `/reload` re-reads the file.

### Runtime selection

The first match is launched, in this order:

1. `AGY_ACP_BIN`, a path to an executable. Point it at a version-named directory to pin a runtime.
2. `~/.local/opt/agy-acp/current/agy_acp_server.par` (or `.exe`).
3. `~/.local/bin/agy_acp_server.par`.
4. `agy_acp_server.par` on `PATH`.
5. `agy` (`agy.exe` on Windows) in an absolute `PATH` directory, then in `~/.local/bin`. Pi launches it with the `acp` subcommand.

`AGY_ACP_BIN` may also name a script that runs `agy acp`. Two server families behave differently:

| Server | Permission ids advertised | `auto` | MCP-over-HTTP advertised |
| --- | --- | --- | --- |
| `agy_acp_server.par` 1.5.2 | `default`, `auto_edit`, `yolo` | no | yes |
| `agy acp` 1.5.18 | `default`, `accept-edits`, `auto`, `plan` | yes | no (detected by name) |

Selecting a mode the server does not advertise fails with the list of advertised modes instead of prompting.

## 🔒 Security and privacy

`yolo` runs commands and edits without confirmation. `auto` asks the server to approve edits and safe commands and to ask before irreversible actions, but `agy` also reads its own `~/.gemini/antigravity-cli/settings.json`: with `toolPermission: "always-proceed"` the server approved every action, including `rm -rf` outside the workspace, in every mode during local tests. Check that setting before relying on `default` or `auto` for safety.

Prompts and code are sent to Google through your signed-in account. Credential values are never shown in status output or errors.

## 🚧 Limitations

- No runtime installer or update check; the signed-manifest installer from the upstream package was removed.
- Settings use direct subcommands and selectors instead of a `SettingsList` screen, and there are no project-level overrides.
- The `agy acp` tool bridge was verified against a local MCP server and unit tests, not a long Pi session.
- The package compiles against the repository's Pi version (1.1.0) while the upstream package targets a newer Pi.

## 🗂️ Package layout

- `src/index.ts` — default-export forwarder.
- `src/extension.ts` — provider, tool, command, and lifecycle registration.
- `src/runtime.ts`, `src/provider.ts`, `src/models.ts`, `src/config.ts` — session runtime, Pi provider, model catalog, settings.
- `src/acp/` — ACP connection, process supervision, runtime resolution, permission policy, and MCP support.
- `src/mcp/`, `src/stream/` — Pi tool bridge and Pi event streaming.
- `test/` — Vitest suites run by the repository's `npm test`.

## 🔎 Keywords

pi, pi-extension, antigravity, agy, acp, agent-client-protocol, provider, gemini

## 📄 License

MIT. See [LICENSE](./LICENSE); it retains the upstream copyright notice.
