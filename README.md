# pi-context

Pi extension that lets the agent manage its own context via an editable mirror file, modeled on Microsoft FreeHand. Work in progress; see `PLAN.md`.

## Commands

- `/context`: open the mirror in `$VISUAL`/`$EDITOR` (TUI). The edit applies to the next request.
- `/context stats`: meter plus per-role token table and the largest items.
- `/context off` / `/context on`: toggle pi-context for this session (persisted on the branch).

Adoptions render in the transcript as `context edited: −14 items, ~−32k tokens`.

## Config

`config.toml` (copy to `${PI_CODING_AGENT_DIR:-~/.pi/agent}/pi-context/config.toml` to override, or run `bun run deploy`).

## Development

```sh
bun install
bun test
bun run typecheck
```
