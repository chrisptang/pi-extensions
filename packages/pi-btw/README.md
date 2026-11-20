# 💬 pi-btw — Ask Side Questions Without Derailing the Main Task

[![npm](https://img.shields.io/npm/v/@narumitw/pi-btw)](https://www.npmjs.com/package/@narumitw/pi-btw) [![Pi extension](https://img.shields.io/badge/Pi-extension-blue)](https://pi.dev) [![License: MIT](https://img.shields.io/badge/license-MIT-green.svg)](./LICENSE)

Ask quick side questions in a lightweight inline card directly above Pi's editor without adding them to the main conversation or interrupting a running agent turn.

## ✨ Features

- Streams side-question answers into a compact left-accented inline card directly above the editor.
- Runs alongside active main-agent work without switching to fullscreen or modifying the main conversation.
- Renders Markdown answers and truncates long replies cleanly with `Tab` to expand or collapse in place, `↑`/`↓`/`PgUp`/`PgDn` to scroll when expanded content exceeds the viewport, and `Enter`/`Esc` to dismiss.
- Passes all keys through to the main editor whenever you start typing or open another dialog.
- Uses Pi's current model and thinking level by default, or saved `pi-btw` overrides.

## 📦 Install

```bash
pi install npm:@narumitw/pi-btw
```

Try without installing permanently:

```bash
pi -e npm:@narumitw/pi-btw
```

Build and try this package locally from the repository root:

```bash
npm --workspace @narumitw/pi-btw run build
pi -e ./packages/pi-btw
```

The package declares `dist/index.ts`, so an unbuilt local checkout must run the build before Pi loads the package directory.
Pi extensions run with the Pi process's user permissions, so install only trusted packages.

## 🚀 Quick start

In TUI mode, run `/btw <question>` at any time—including while the main agent is busy—to stream an inline answer above the editor.
Press `Tab` to expand or collapse truncated replies, `Esc` to cancel an in-flight answer, and `Enter` or `Esc` (with an empty editor) to dismiss the card.

## 💬 Commands

| Command | Purpose |
| --- | --- |
| `/btw <question>` | Stream a side answer into the inline card above the editor. |
| `/btw` | Open the quick menu to ask a side question, dismiss an active card, or change settings. |

Both routes require interactive TUI mode and a model with usable credentials; see [Settings](#-settings).
Side questions and up to the latest 40,000 characters of the current main-branch conversation context are sent to that model's provider.
Answers never modify the main conversation history or editor draft.
Running a new `/btw <question>` replaces and aborts any currently displayed card; `/new`, `/resume`, `/reload`, and session shutdown clear the card and cancel any active request.

### Controls

When the inline card is visible, no overlay or dialog is open, and the main editor is empty:

- `Tab` toggles inline expansion and collapse when the answer is truncated.
- `↑`, `↓`, `PgUp`, and `PgDn` scroll when an expanded answer exceeds the available terminal height.
- `Esc` (or `Ctrl+C`) cancels an in-flight request and closes the card without interrupting the main agent.
- `Enter` or `Esc` dismisses a completed or failed card.

Typing in the main editor or opening another dialog (such as `/settings`) immediately yields all keys back to Pi.
As an intentional visual deviation from horizontal-rule widgets, the card omits a top horizontal divider and relies on its left accent bar plus Pi's built-in widget spacer.

## ⚙️ Settings

By default, `/btw` uses the current session model and thinking level.
To customize them, edit:

```text
$PI_CODING_AGENT_DIR/pi-btw.json
```

The default path is `~/.pi/agent/pi-btw.json`.
`PI_CODING_AGENT_DIR` is an existing Pi setting; `pi-btw` does not add any environment variables.

```json
{
  "model": "anthropic/claude-sonnet-4-5",
  "thinkingLevel": "low"
}
```

- `model`: Optional `provider/model-id` reference (only the first `/` is the separator, so IDs like `openrouter/anthropic/claude-sonnet` work). If missing or unauthenticated, `pi-btw` warns and falls back to the current session model. This affects only `/btw`.
- `thinkingLevel`: Optional fixed starting level (`off`, `minimal`, `low`, `medium`, `high`, `xhigh`, or `max`), clamped to the chosen side model's capabilities. Omit it—or select **Same as main thread** in `/btw` → **Settings**—to follow the main session's current thinking level.

Reading a missing settings file has no side effects; `pi-btw` creates the file only after an explicit Settings save.
Within one Pi process, saves are serialized and published atomically through a same-directory temporary file and rename (`0600`), preserving `model` and unknown fields.
Malformed, oversized (> 64 KiB), or non-UTF-8 files are never overwritten and appear as read-only in Settings.
The file is read on each `/btw` invocation, so manual edits take effect without `/reload`.

## 🚧 Limitations

- `/btw` supports interactive TUI mode only.
- Side answers are ephemeral single-turn cards and are not persisted across dismissals, `/new`, `/resume`, `/reload`, or restarts.
- Side context includes the latest 40,000 characters of the current main branch and adds a truncation notice when earlier context is omitted.

## 🗂️ Package layout

```text
packages/pi-btw/
├── src/                               # Authoritative implementation and helpers
│   ├── index.ts                       # Thin Pi entrypoint
│   ├── btw.ts                         # Command, lifecycle, and model resolution
│   ├── inline-widget.ts               # Inline left-bar card component and key filter
│   ├── side-question.ts               # Streaming side-question runner
│   ├── menu.ts                        # /btw menu and settings screen
│   ├── settings.ts                    # Settings validation and atomic persistence
│   └── text.ts                        # Terminal control sanitization
├── dist/                              # Generated Jiti runtime
├── scripts/build-runtime.mjs          # Runtime builder
└── test/                              # Behavior and lifecycle coverage
```

The generated runtime is built from `src/index.ts` and does not import back into `src`.

## 🔎 Keywords

Pi extension, Pi coding agent, AI coding agent, side question command, inline widget, TypeScript Pi package, npm Pi extension.

## 📄 License

MIT.
See [`LICENSE`](./LICENSE).
