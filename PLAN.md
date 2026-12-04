# pi-context — Plan

Pi extension that lets the agent manage its own context, modeled on Microsoft FreeHand.

## 1. How FreeHand does it

Source: `src/freehand/runtime/agent.py`, `src/freehand/prompt.md`, `runtime/calltrace.py`, `runtime/compaction.py`.

| Mechanism | FreeHand behavior |
|---|---|
| Editable transcript | After every turn the harness writes the full input-item list (no system prompt) to `transcript.json` (`{"items":[...]}`) in the session dir. |
| Model edits it with bash | No special tool. The model edits the file with ordinary shell commands: delete, shorten, reorganize, or insert items. |
| Adoption | `load_transcript_if_edited()` runs **before each model call** and **mid-turn after tool calls**. It compares the file's sha256 with the last written one. On a change it uses the file's items, then appends the current turn's items written since (`tail`). |
| Validation / revert | An edited transcript stays "pending" until the API accepts it. On HTTP 400/422 (or tool-pair stream errors) it restores `.state/transcript.last_good.json` and tells the model why in a harness note. Unpaired tool calls get a synthetic error result. |
| Meter | After every turn it appends a `[harness] turn N \| context X / window \| in/cached/out \| $cost \| min` note. The model sees the cost of its context and decides when to prune. |
| Token estimate after edit | `estimate_tokens()`: scales the last real input-token count by the change in JSON size, counting images separately (~1500 tokens each). The estimate is shown until the next real usage report. |
| Prompt | About 200 words of description and no rules: "Your editable context is stored in {transcript_path}… remove, shorten or reorganize… if the file changes, your version is what gets sent next." Image viewing works by adding an image part to the file. |
| Lossless trace | Every request and every edit (removed/added hashes) goes to a content-addressed trace **outside** any directory the model reads, so pruned content cannot be looked up again. |
| Compaction | Off by default (an optional threshold summarizer adapted from pi). The model owns its memory. |
| Notes | Harness notes queue up and go to the model as developer/system messages before the next call. |
| Human | `/context` opens the transcript in `$EDITOR`. Edits made between turns are adopted the same way. |

## 2. Mapping to pi

pi 1.8 already has the main primitive: **`context_edit` session entries**. They are append-only and branch-relative. `replacement: null` omits the target, and `{content}` replaces it. The original stays in the raw history, UI and accounting. Extensions can emit them as `turn_end` / `agent_before_settle` boundary drafts.

| FreeHand | pi-context |
|---|---|
| `transcript.json` rewritten after each turn | Mirror file written from `ctx.sessionManager.buildSessionProjection()` at `session_start`, `turn_end` and `agent_settled` |
| Adopt file edits before the next call | At `turn_end`: hash check → diff against the projection → return `context_edit` (and `custom_message`) drafts. Pi persists them, and the next request uses them |
| `last_good` revert | On a provider 4xx after an edit: append restoring `context_edit`s (latest edit wins) and add a note |
| Meter note | `custom_message` (`customType: "pi-context-meter"`, `display: false`) appended at `turn_end`, built from `ctx.getContextUsage()` and session cost |
| Lossless trace | Free. Pi's session JSONL keeps the originals. The mirror never exposes them |
| Descriptive prompt | `before_agent_start` → `systemPromptOptions.sections["pi-context"]` (a section patch, so the prompt cache survives) |
| Compaction off | `session_before_compact` → `{cancel:true}` for `reason:"threshold"` when configured. `overflow` is still allowed as a safety net |
| `/context` | Command that opens the mirror in `$EDITOR`. The edit is adopted at the next boundary |

## 3. Design

### 3.1 Mirror file

Path: `${PI_CODING_AGENT_DIR:-~/.pi/agent}/pi-context/<sessionId>/context.yaml`. It sits outside the cwd so repo tools don't pick it up.

Uses a simplified, provider-neutral format rather than raw messages, so edits are cheap and safe:

```yaml
meter: {tokens: 41200, window: 200000, cost: 0.83}
items:
  - {id: a1b2c3d4, role: user, tokens: 120, content: "..."}
  - id: b2c3d4e5
    role: assistant
    tokens: 300
    content:
      - {type: text, text: "..."}
      - {type: toolCall, id: call_1, name: bash, arguments: {...}}
  - id: c3d4e5f6
    role: toolResult
    toolCallId: call_1
    tokens: 9000
    content: |-
      multi-line output, unescaped
```

YAML rather than JSON: multi-line text is written as literal block scalars, so tool output that is itself JSON isn't escaped again when stored, and dumping the file doesn't pile up backslashes.

- `id` = session entry id (the edit target). Only editable roles: user, assistant, toolResult, custom_message.
- System messages, compaction summaries and branch summaries are left out (read-only; pi owns them).
- Thinking blocks are written without `thinkingSignature` (opaque base64). The validator always restores thinking blocks verbatim.
- Images appear as `{type: image, ref: <sha>}` stubs, so base64 never reaches the file. A stub left in place keeps the image. A removed stub drops it.
- Per-item `tokens` estimate (chars/4, images ~1500), so the model can see what's heavy.

### 3.2 Diff → edits (`src/diff.ts`)

| File change | Emitted |
|---|---|
| Item removed | `context_edit {targetId, replacement:null}` |
| Item content changed | `context_edit {targetId, replacement:{content}}` (string or blocks; image stubs resolved back to the original data) |
| New item without `id` (appended at end) | `custom_message {customType:"pi-context-note", display:false}`, e.g. the model's own summary or notes |
| Previously omitted item restored | `context_edit` with the original content |
| Reorder / mid-list insertion / role or id change | Rejected. The note names the item. pi's projection cannot reorder |

Integrity rules, enforced before emitting:
- Omitting an assistant `toolCall` block also omits its matching `toolResult`, and the reverse. An orphan is repaired automatically, and the note says so.
- Assistant content must stay a non-empty array. Leaving only thinking blocks is rejected.
- The current turn's items (written after the mirror) are kept untouched. This is FreeHand's `tail`.

### 3.3 Lifecycle (`src/index.ts`)

1. `session_start` / `session_tree`: rebuild the mirror from the active branch and store `{sha, idSet}` in memory.
2. `before_agent_start`: add the prompt section (path, format, meter meaning, rules for ids and new items).
3. `turn_end`:
   a. If the mirror's sha changed → parse → diff → validate.
   b. Return `entries: [...event.entries, ...edits, meterMessage]`.
   c. Rewrite the mirror from `event.context.contextEntries` (the preview with edits applied).
   d. Mark the state pending and journal it.
4. `after_provider_response` status 400/422 while pending → queue a revert. The next boundary emits restoring edits plus a note (FreeHand's `transcript_revert`).
5. `agent_before_settle`: same adoption as `turn_end`, so a final-turn edit isn't lost. Never sets `continue`.
6. `agent_settled`: rewrite the mirror (the human may `/context` between turns).
7. `session_before_compact`: cancel `threshold` when `compaction = "off"`.

Between-turn human edits get adopted at the next `turn_end`, which is after the first request of the next run. Gap: see §6.

### 3.4 Meter

Appended once per turn: `[pi-context] turn 12 | context 41,200 / 200,000 | in 380k (cached 310k) out 22k | $0.83 | 6.1 min`. After an edit the context figure is an estimate (FreeHand's `estimate_tokens`) until the next usage report.

Option: `meter = "persist" | "latest" | "off"`. `latest` omits the previous meter with a `context_edit`. That trades a tiny cache miss for less clutter.

### 3.5 Commands / UI

- `/context`: open the mirror in `$EDITOR`. `/context stats`: per-role token table and the largest items.
- An entry renderer for adoption events: "context edited: −14 items, ~−32k tokens".
- Footer status via `ctx.ui` (optional; pi-bar can read it).

### 3.6 Config (`config.toml`, same layout as pi-bar)

```toml
enabled = true
compaction = "off"        # off | pi  (off cancels threshold compaction)
meter = "persist"         # persist | latest | off
path = ""                 # override mirror dir
tool = false              # also register a structured `context` tool (§3.7)
```

### 3.7 Optional structured tool (`tool = true`)

For models that handle JSON-in-bash poorly. `context` tool with `list` (ids, roles, tokens, first line), `omit {ids}`, `replace {id, text}` and `note {text}`. It produces the same drafts through the same validator. FreeHand deliberately has no such tool, so it's off by default.

## 4. Layout

```
pi-context/
  index.ts              export { default } from './src/pi-context.js'
  src/pi-context.ts     event wiring
  src/mirror.ts         projection → file, file → parsed items, hashing
  src/diff.ts           diff + integrity validation → drafts
  src/meter.ts          status line + post-edit token estimate
  src/prompt.ts         system prompt section text
  src/config.ts
  tests/                bun test: diff cases, tool-pair repair, image stubs, revert
  config.toml  package.json  tsconfig.json  mise.toml  README.md
```

Package conventions copied from `pi-bar` (bun test, tsc typecheck, `pi.extensions`).

## 5. Milestones

1. Mirror write and read with ids, plus the prompt section.
2. Diff → `context_edit` (omit/replace) through `turn_end`, with tool-pair integrity.
3. Meter, post-edit estimate, compaction cancel.
4. Revert on provider rejection, then `agent_before_settle` adoption.
5. `/context` command, entry renderer, stats.
6. Optional `context` tool. README. Publish.

## 6. Open questions / risks

- **Between-turn edits** (resolved): neither `ReadonlySessionManager` nor `ExtensionCommandContext` can append `context_edit`. A `context` hook applies an unadopted mirror edit in memory to each request (the projection must be a prefix of the request messages); the next boundary persists it. A provider 400/422 on that request drops the edit with a notice; a 2xx means it is adopted without a pending revert.
- **Thinking blocks**: Anthropic signatures break if the content of an assistant message with thinking is replaced. Default: preserve the thinking blocks on replace, or strip them and rely on pi's handling. Needs a test.
- **Cache cost**: every edit invalidates the prompt cache from the first changed item. The meter shows cached tokens so the model can learn this, as in FreeHand.
- **Frontier-model dependency**: the FreeHand paper reports this only pays off with strong models. Keep it easy to toggle per session (`/context off`). Implemented as a `pi-context-toggle` custom entry on the branch; off disables adoption, meter, prompt section and compaction cancel.
- **Parallel sessions**: the mirror path is keyed by sessionId, and forks get a new file.
