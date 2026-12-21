# 🏷️ pi-auto-title — Automatically Name Pi Sessions

[![npm](https://img.shields.io/npm/v/@chrisptang/pi-auto-title)](https://www.npmjs.com/package/@chrisptang/pi-auto-title) [![Pi extension](https://img.shields.io/badge/Pi-extension-blue)](https://pi.dev) [![License: MIT](https://img.shields.io/badge/license-MIT-green.svg)](./LICENSE)

Automatically generate concise, descriptive session titles after the second interaction turn, using the fast and lightweight `haiku` model from `model-alias.json`.

Pi defaults to un-named sessions that fall back to raw message previews. `pi-auto-title` waits until Turn 2 settles—when the session's actual intent and scope have converged—and then names the session cleanly in the background without interrupting your workflow.

## ✨ Features

- **Turn 2 Trigger**: Names the session at the first idle settle once the second user turn has happened, avoiding noisy or premature titles from exploratory first prompts.
- **Model Alias Integration**: Defaults to resolving the `haiku` alias from `~/.pi/agent/model-alias.json`, with robust multi-tier fallback (catalog search, fast models, or current model).
- **Silent & Non-intrusive**: Executes asynchronously during idle boundaries (`agent_settled`), updating the UI title bar and session list without success toasts.
- **Periodic Recalibration**: Re-generates auto-generated titles every `refreshInterval` user turns (default `5`, so turns 5, 10, 15, ...) at the next idle settle, while keeping manual names untouched.
- **Manual Intent Respected**: Background naming never overwrites user-specified names set via `--name`, `/name`, `/auto-title set`, or RPC.
- **Compact & Prompt-Cache Safe**: Uses up to the most recent 20 user/assistant turns, capped at 500 characters per role per turn with explicit role labels and tool outputs omitted; does not inject synthetic messages into the conversation history.
- **Custom Title Prompt**: Reads your Markdown system prompt from user or trusted project settings, falling back to the built-in task-focused prompt.
- **On-demand Regeneration**: Force generate or manually set titles anytime via `/auto-title`.

## 📦 Install

```bash
pi install npm:@chrisptang/pi-auto-title
```

Try it without installing permanently:

```bash
pi -e npm:@chrisptang/pi-auto-title
```

Try the package from this repository checkout:

```bash
pi -e ./packages/pi-auto-title
```

Restart Pi or run `/reload` after installation. Pi extensions run with your user permissions, so install only trusted packages.

## 🚀 Quick start

1. Ensure you have a `haiku` model alias configured in `~/.pi/agent/model-alias.json` (or any valid Anthropic/OpenRouter credentials):

```json
{
  "aliases": {
    "haiku": "anthropic/claude-3-5-haiku-20241022"
  }
}
```

2. Start a new session in Pi and chat normally:
   - **Turn 1**: You ask an initial question or task.
   - **Turn 2**: You clarify or provide specific requirements.
   - When the agent finishes responding to Turn 2, your session title is automatically generated and updated in the TUI header and `/resume` picker!

## ⚙️ Settings

Configure preferences in `~/.pi/agent/pi-auto-title.json` or project-local `<workspace>/.pi/pi-auto-title.json`:

```json
{
  "enabled": true,
  "model": "haiku",
  "triggerTurn": 2,
  "refreshInterval": 5,
  "maxTitleLength": 40,
  "fallbackToCurrentModel": true
}
```

| Setting | Type | Default | Description |
| --- | --- | --- | --- |
| `enabled` | `boolean` | `true` | Enable or disable automatic session naming. |
| `model` | `string` | `"haiku"` | Model alias or `provider/model-id` used for title generation. |
| `triggerTurn` | `number` | `2` | Minimum user interaction rounds before titling triggers at the next idle settle (1-indexed). |
| `refreshInterval` | `number` | `5` | Recalibrate an auto-generated title whenever the user turn count is a multiple of this integer (min `2`, max `20`, default `5`). Invalid values fall back to `5` without modifying the file. |
| `maxTitleLength` | `number` | `40` | Maximum character length for generated titles. |
| `fallbackToCurrentModel` | `boolean` | `true` | Fallback to active session model if alias resolution fails. |

### Custom title prompt

Create `~/.pi/agent/system-prompts/auto-title.md` to replace the built-in title system prompt:

```markdown
Name the user's core task using a concrete action and subject.
Do not use vague wording such as "optimize" or "improve".
Match the user's language and return only the title, without quotes or commentary.
```

The first non-empty readable file wins: trusted project `<workspace>/.pi/system-prompts/auto-title.md`, then user `~/.pi/agent/system-prompts/auto-title.md`, then the built-in prompt. The user path follows Pi's agent directory (`PI_CODING_AGENT_DIR`). Missing or whitespace-only files fall through; read failures also fall through and warn in TUI/RPC modes. Reads do not create or modify files.

Files are reread for each automatic or manual generation, so edits apply without restarting. Auto-generated titles are recalibrated every `refreshInterval` user turns; manually named sessions are never overwritten automatically. Use `/auto-title` to regenerate any title on demand. Your file replaces rather than extends the built-in instructions, so include any desired language and output-format rules. Title cleanup and `maxTitleLength` still apply.

## 💬 Commands

| Command | Description |
| --- | --- |
| `/auto-title` | Generate a title immediately from the current conversation, replacing any existing title even when automatic naming is disabled. |
| `/auto-title status` | Display auto-title status, current session name, and turn count without generating a title. |
| `/auto-title set <name>` | Manually set the session title; names may contain spaces and are trimmed at both ends. |

Generation and `set` work in TUI, RPC, print, and JSON modes; TUI/RPC also receive notifications. `status` requires TUI/RPC and reports an error in print/JSON. Unknown arguments, extra arguments after `status`, and missing names after `set` are rejected with usage instructions (a notification in TUI/RPC, an error in print/JSON). Argument completion offers only `status` and `set`.

The former `/auto-title generate` and `/auto-title now` commands have been removed; use `/auto-title` instead. Use `/auto-title status` for the former no-argument status view. Switching or closing the session, starting another generation, or setting a title with `set` cancels an in-progress title request so its stale result cannot overwrite the title.

## 🗂️ Package layout

```text
packages/pi-auto-title/
├── src/
│   ├── index.ts        # Thin Pi entrypoint forwarder
│   ├── auto-title.ts   # Core lifecycle listeners and command registration
│   ├── alias.ts        # Model alias resolution and fallback ladder
│   ├── context.ts      # Bounded turn extraction and context compaction
│   ├── generator.ts    # Prompt engineering, LLM completion, and title sanitization
│   ├── prompt-file.ts  # Trusted project and user system-prompt resolution
│   └── settings.ts     # Settings loading and persistence
└── test/               # Lifecycle, alias, context, and sanitizer tests
```

## 🔎 Keywords

Pi extension, Pi coding agent, session title, auto name, model alias, haiku, session management, productivity.

## 📄 License

MIT. See [`LICENSE`](./LICENSE).
