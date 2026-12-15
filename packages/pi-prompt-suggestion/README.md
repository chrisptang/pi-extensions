# 💡 pi-prompt-suggestion — Inline Next-Prompt Ghost Suggestions

Show a muted inline next-prompt suggestion inside Pi's empty editor once the agent finishes a turn, and insert it with a single keypress to keep working without typing repetitive follow-ups.

After an agent reply settles in a multi-turn session, the next step is often clear: run tests, apply a proposed change, answer a direct question, or check the diff. This extension generates one concise, actionable follow-up prompt in the background via an isolated model call using your active session model by default, leaving your main session history and prompt-cache prefix untouched.

## ✨ Features

- Renders muted inline ghost text inside Pi's empty TUI editor with a dynamic key hint based on your active keybindings.
- Accepts ghost text with either `tui.input.tab` (default `Tab`) or `tui.editor.cursorRight` (default `→` / `Ctrl+F`) without auto-submitting, inserting the full untruncated response and keeping undo history intact.
- Chains onto any previously installed editor factory returned by `getEditorComponent()` and keeps `CustomEditor` behavior such as embedded working status, shortcuts, and prompt history.
- Triggers automatically only when the active branch has more than one user message by default (`minUserMessages: 2`).
- Uses the active session's main model by default, with an optional `provider/model-id` override and a configurable output token budget (default `16384` to leave headroom for model thinking).
- Selects branch context newest-first up to `10` turns and `100000` characters by default, with toggles for image placeholders, tool call summaries, and tool outputs.
- Provides `/prompt-suggestion` to edit settings and inspect, edit, or reset the Markdown template file (`prompt-suggestion.md`).

## 📦 Install

```bash
pi install npm:@chrisptang/pi-prompt-suggestion
```

Try without installing permanently:

```bash
pi -e npm:@chrisptang/pi-prompt-suggestion
```

Try this package locally from the repository root:

```bash
pi -e ./packages/pi-prompt-suggestion
```

Pi extensions run with the Pi process's user permissions, so install only trusted packages.

## 🚀 Quick start

Start an interactive Pi TUI session and send at least two user messages. Once the agent stops and the editor is empty, a muted follow-up prompt appears inline:

- Press `Tab`, `→`, or `Ctrl+F` (or your rebound `tui.input.tab` / `tui.editor.cursorRight` keys) to insert the full suggestion into the editor without sending it.
- Typing or pasting hides the ghost text temporarily; deleting your draft back to an empty editor shows the cached suggestion again. Press `Esc` (`app.interrupt`) while the editor is empty to dismiss it for the current turn.
- Run `/prompt-suggestion` to update settings, request a one-off suggestion, or customize the Markdown instructions file.

## 💬 Commands

`/prompt-suggestion` accepts no arguments; passing text notifies an error in interactive sessions or throws in print and JSON modes.

- In **TUI mode**, it opens a menu to update user settings, view or edit user and project prompt files in Pi's editor, generate or clear a suggestion on demand, inspect resolved status and warnings, and read help. Settings changes save immediately when picked; pressing `Esc` closes the menu without undoing earlier saved changes.
- In **RPC mode**, it sends a concise status notification containing the effective configuration values and file paths.
- In **print and JSON modes**, it throws an error stating that an interactive TUI or RPC session is required.

## ⚙️ Settings

Missing files are never created on read. Values merge from built-in defaults, then the user file, then the project file when the project is trusted:

| Scope | Path | Condition |
| --- | --- | --- |
| Project | `<workspace>/.pi/pi-prompt-suggestion.json` | Project is trusted |
| User | `~/.pi/agent/pi-prompt-suggestion.json` | Always considered |

The user directory follows `PI_CODING_AGENT_DIR`. Changes saved through `/prompt-suggestion` write atomically to the user file with `0600` permissions, serialize writes within one Node.js process, preserve unrecognized keys, and refuse to touch a malformed existing file. Manual edits to either file apply on the next settled turn without restarting Pi. Malformed files are ignored with a one-time warning so defaults (or the valid scope) stay active.

| Key | Type / range | Default | Purpose |
| --- | --- | --- | --- |
| `enabled` | `boolean` | `true` | Turn automatic background suggestions after `agent_settled` on or off. |
| `minUserMessages` | integer `1..20` | `2` | Minimum non-empty user messages on the active branch before triggering. |
| `maxChars` | integer `20..10000` | `200` | Soft target length injected into the built-in system prompt. Model output is not truncated or line-dropped; terminal escape controls are stripped line by line for safety. |
| `maxOutputTokens` | integer `256..131072` | `16384` | Output token cap passed to the model call (includes reasoning/thinking tokens). |
| `maxTurns` | integer `1..100` | `10` | Maximum recent user turns selected while scanning the active branch in reverse chronological order. |
| `maxContextChars` | integer `500..1000000` | `100000` | Maximum character budget accumulated newest-first across selected messages (selected messages are then sent in chronological order; if the single newest message exceeds this cap, its tail is kept). |
| `includeImagePlaceholders` | `boolean` | `true` | Represent image blocks as short `[Attached image]` placeholders in extracted context. |
| `includeToolNames` | `boolean` | `true` | Summarize unique tool call names per assistant message. |
| `maxToolNamesPerMessage` | integer `1..100` | `8` | Maximum unique tool names listed per assistant message when `includeToolNames` is enabled. |
| `includeToolResults` | `boolean` | `false` | Include text/image payloads from `toolResult` messages inside `maxContextChars`. |
| `model` | `"provider/model-id"` | unset | Optional model pin. When unset, missing, or without configured credentials, the current session's main model is used directly. |
| `skipOnAbort` | `boolean` | `true` | Skip automatic generation when the settled turn ended aborted. |

Minimal example (`~/.pi/agent/pi-prompt-suggestion.json`):

```json
{
  "maxTurns": 10,
  "maxContextChars": 100000,
  "maxChars": 200,
  "maxOutputTokens": 16384
}
```

## 📝 Custom prompt template

This package uses the same `system-prompts/` directory path convention as `@chrisptang/pi-compaction-prompt`. When a non-empty `prompt-suggestion.md` file exists, its contents are sent verbatim as the system prompt wording for the suggestion call instead of the built-in default; the first readable, non-whitespace file wins:

| Scope | Path | Condition |
| --- | --- | --- |
| Project | `<workspace>/.pi/system-prompts/prompt-suggestion.md` | Project is trusted |
| User | `~/.pi/agent/system-prompts/prompt-suggestion.md` | Always considered |

Open `/prompt-suggestion` and select **System prompt** to read the active text, edit either scope inside Pi's editor (saving blank text deletes that file; pressing `Esc` leaves files unchanged), or delete an existing file to fall back to the next scope. Files are capped at 64 KiB and re-read on each run.

## 🔒 Security and privacy

- When enabled, the extension sends recent messages from the active branch (selected newest-first, default up to `10` turns and `100000` characters, with image placeholders and tool call names on by default and raw `toolResult` payloads off unless `includeToolResults` is enabled) to the active session model (or pinned `model`) using Pi's configured provider credentials.
- It reads and writes only its own JSON settings files and `system-prompts/prompt-suggestion.md` files, and never accesses private configuration owned by other extensions.
- Project-scoped settings and prompt files are read and written only when Pi marks the workspace as trusted.
- Model output, paths, and warnings have terminal escape and bidi control sequences stripped before display without truncating suggestion text.

## 🚧 Limitations

- **Empty-line `Tab` completion:** Pi triggers file completion on `Tab` even on an empty line. While ghost text is shown, `tui.input.tab` accepts the ghost text first; press `Esc` (`app.interrupt`) once to dismiss it and restore normal `Tab` completion.
- **TUI-only rendering:** Inline ghost text runs strictly in interactive `tui` mode and stays inactive in `rpc`, `print`, and `json` modes.
- **Single-line inline preview:** The empty editor renders a single horizontal ghost-text preview line fitted to the terminal width; accepting inserts the full untruncated text (including any newlines returned by the model).
- **In-process write ordering:** File writes are atomic and serialized per path inside one Node.js process, without cross-process advisory locks.
- **Editor factory ordering:** Extensions loaded after this package must also wrap `ctx.ui.getEditorComponent()` instead of replacing the editor outright.

## 🗂️ Package layout

| Path | Purpose |
| --- | --- |
| `src/index.ts` | Extension entrypoint forwarder |
| `src/prompt-suggestion.ts` | Pi lifecycle hooks, stale-result guards, and `/prompt-suggestion` command |
| `src/editor.ts` | In-place `EditorComponent` ghost-text wrapper and paste/input handling |
| `src/keybindings.ts` | Keybinding classification, terminal-mode reachability probing, and inline hint text |
| `src/context.ts` | Reverse-chronological active-branch context builder and user-message counter |
| `src/generator.ts` | Current-model resolution, control-safe response unwrapping, and background generation call |
| `src/settings.ts` | Settings validation, scope precedence, and atomic serialized writes |
| `src/prompt-file.ts` | Trusted project and user Markdown template loader and writer |
| `src/menu.ts` | Menu-first `/prompt-suggestion` interface built on `@narumitw/pi-tui-kit` |

## 🔎 Keywords

pi-package, pi-extension, pi, prompt-suggestion, ghost-text, autocomplete, follow-up, productivity

## 📄 License

[MIT](./LICENSE)
