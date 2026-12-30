# 🏷️ pi-auto-title — Automatically Name Pi Sessions

[![npm](https://img.shields.io/npm/v/@chrisptang/pi-auto-title)](https://www.npmjs.com/package/@chrisptang/pi-auto-title) [![Pi extension](https://img.shields.io/badge/Pi-extension-blue)](https://pi.dev) [![License: MIT](https://img.shields.io/badge/license-MIT-green.svg)](./LICENSE)

Name Pi sessions after the first user turn and keep the title accurate as the task evolves.

## ✨ Features

- **First-turn naming**: Generates a title when Pi first becomes idle after your prompt, even for a one-turn session.
- **Model Alias Integration**: Defaults to resolving the `haiku` alias from `~/.pi/agent/model-alias.json`, with robust multi-tier fallback (catalog search, fast models, or current model).
- **Silent & Non-intrusive**: Executes asynchronously during idle boundaries (`agent_settled`), updating the UI title bar and session list without success toasts.
- **Periodic Recalibration**: At turns 5, 10, 15, … by default, the model reviews the current automatic title. It returns the title verbatim unless the goal has shifted or new details make the title inaccurate or too vague.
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

2. Start a session and ask a question. After the first response, look for the title in the TUI header or `/resume`.
3. Continue the task. A follow-up like “run the tests” should keep the original title. If you switch tasks, the next review can update it.

## ⚙️ Settings

Edit `~/.pi/agent/pi-auto-title.json` or `<workspace>/.pi/pi-auto-title.json`. Trusted project values override user settings field by field. Settings are reread at each idle settle and command. To delay naming until the second turn, set `{ "triggerTurn": 2 }`.

| Setting | Type | Default | Description |
| --- | --- | --- | --- |
| `enabled` | `boolean` | `true` | Enable or disable automatic session naming. |
| `model` | `string` | `"haiku"` | Model alias or `provider/model-id` used for title generation. |
| `triggerTurn` | `number` | `1` | Minimum number of user turns before naming (positive integer). |
| `refreshInterval` | `number` | `5` | Review the automatic title at multiples of this integer (`2`–`20`). Invalid values are ignored. |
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

Files are reread for each generation. Your file replaces the built-in system prompt, so include any desired language and output-format rules. Periodic reviews still include the current title and instructions to keep or revise it in the title request. Cleanup and `maxTitleLength` apply to new titles.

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
