# pi-context

Pi extension that lets the agent manage its own context via an editable mirror file, modeled on Microsoft FreeHand. Work in progress; see `PLAN.md`.

## Config

`config.toml` (copy to `${PI_CODING_AGENT_DIR:-~/.pi/agent}/pi-context/config.toml` to override, or run `bun run deploy`).

## Development

```sh
bun install
bun test
bun run typecheck
```
