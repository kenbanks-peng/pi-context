# pi-context

Pi extension that lets the agent manage its own context, modeled on Microsoft FreeHand. Pi keeps an editable mirror of the context in a YAML file. The agent edits it with ordinary shell commands, and pi sends the edited version on the next request. Design notes are in `PLAN.md`.

## Install

```sh
pi install npm:@npm-ken/pi-context
```

From a checkout: `bun install && bun run deploy` (installs `./index.ts` and copies `config.toml` to the agent dir).

## How it works

- **Mirror file**: `${PI_CODING_AGENT_DIR:-~/.pi/agent}/pi-context/<sessionId>/context.yaml`, outside the repo. It is rewritten after each turn from the active branch:

  ```yaml
  meter:
    tokens: 41200
    window: 200000
    cost: 0.83
  items:
    - id: a1b2c3d4
      role: user
      tokens: 120
      content: fix the failing test
    - id: c3d4e5f6
      role: toolResult
      toolCallId: call_1
      tokens: 9000
      content: |-
        line one
        line two
  ```

  Items are user, assistant, toolResult and custom_message entries. System prompts and summaries are left out. Multi-line text is written as literal `|` blocks, so it isn't escaped. Images appear as `{type: image, ref: <sha>}` stubs. Thinking signatures are left out of the file and restored when the context is sent.
- **Edits**: remove an item to omit it, change `content` to rewrite it, or append an item without an `id` to add a note. Edits are adopted at the next turn boundary as pi `context_edit` entries, so the originals stay in the session log. Removing a tool call also removes its result, and the reverse. Thinking blocks are kept verbatim. Reordering, changing ids or roles, and inserting mid-list are rejected with a note to the model.
- **Revert**: if the provider rejects a request after an edit (HTTP 400/422), the edit is reverted and the model is told why.
- **Meter**: each turn appends a hidden note like `[pi-context] turn 12 | context 41,200 / 200,000 | in 380k (cached 310k) out 22k | $0.83 | 6.1 min`. After an edit, the context figure is an estimate until the next usage report.
- **Prompt**: a short system prompt section describes the file. It has no rules about when to prune.
- **Compaction**: threshold compaction is cancelled by default because the model owns its memory. Overflow compaction still runs.

## Commands

- `/context`: open the mirror in `$VISUAL`/`$EDITOR` (TUI). The edit applies to the next request.
- `/context view`: full-screen, read-only view of what the model receives next (pending mirror edits applied; system prompt omitted). Keys: `j`/`k` or ↑/↓, `Ctrl-d`/`Ctrl-u` half page, `Ctrl-f`/`Ctrl-b` page, `gg`/`G`, `q`/Esc. The main chat always shows the full session log.
- `/context stats`: meter plus per-role token table and the largest items.
- `/context off` / `/context on`: toggle pi-context for this session (persisted on the branch).

Adoptions render in the transcript as `context edited: −14 items, ~−32k tokens`.

## `context` tool

A structured `context` tool is registered by default (`tool = false` disables it):

| Action | Arguments | Effect |
|---|---|---|
| `list` | | One line per item: id, role, tokens, first line |
| `omit` | `ids` | Remove items |
| `replace` | `id`, `text` | Rewrite an item as text (assistant thinking and tool calls are kept) |
| `note` | `text` | Append a note |

The tool writes the mirror after running the same validator as hand edits, and the usual adoption applies the edit. When the run settles, every `context` tool call and result is removed from context (assistant messages keep their other blocks), so curating context leaves no trace. Shell edits, by contrast, leave their commands and output behind.

## Config

`config.toml` (copy to `${PI_CODING_AGENT_DIR:-~/.pi/agent}/pi-context/config.toml` to override):

```toml
enabled = true
compaction = "off"        # off | pi  (off cancels threshold compaction)
meter = "persist"         # persist | latest | off  (latest omits the previous meter note)
path = ""                 # override mirror dir
tool = true               # register the self-erasing `context` tool
```

## Development

```sh
bun install
bun test
bun run typecheck
```

## License

MIT
