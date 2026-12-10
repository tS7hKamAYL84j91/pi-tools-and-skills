# Scripts

Repository checks, setup, and operator tools.

## Checks

- `check-namespace.mjs` compares extension commands and prompt names with the reserved Pi commands in `builtins.json` (`npm run check`).
- `check-package-imports.mjs` resolves package entrypoints and their imports without running extension code (`make check-package-imports`, CI install smoke test).
- The template fixture test also runs in `npm run check`. `npm run security:semgrep` runs the [custom Semgrep rules](../rules/README.md) directly.

## Setup

- `setup-pi`, `setup-pi-clean` — register or remove this checkout globally, or for one project with `--project <dir>` (see `make help`).
- `pi-package-settings.py` — package-settings helper used by the above.

## Operator utilities

- `migrate-kanban-log.mjs <kanbanDir> --dry-run` — preview a one-time legacy board-log migration. See [Kanban](../extensions/pi-kanban/README.md) before applying it.
- `agy-fleet-pane` — launch a provisioned Antigravity Fleet pane; see [Fleet MCP](../fleet-mcp/README.md) for the identity and access boundaries.

## Compatibility forwarders

- `pi-agents-pane` — keeps the old launch path working for existing Zellij layouts. Use [`agent-hub-pane/pi-agents-pane`](../agent-hub-pane/README.md) for new layouts.
