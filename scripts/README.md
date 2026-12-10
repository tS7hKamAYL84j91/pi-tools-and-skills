# Scripts

Repository automation and developer CLI helpers. None is loaded by Pi at runtime.

## Checks

- `check-namespace.mjs`, `check-template-safety.mjs` — `npm run check` guards. `check-package-imports.mjs` runs in the CI install/import smoke test and the Goal completion hook.
- `semgrep-scan.mjs` — `npm run security:semgrep`, using [`../rules/`](../rules/README.md).
- `builtins.json` — reserved Pi command names used by the namespace check.

## Setup

- `setup-pi`, `setup-pi-clean` — register or remove this checkout globally, or for one project with `--project <dir>` (see `make help`).
- `pi-package-settings.py` — package-settings helper used by the above.

## Operator utilities

- `migrate-kanban-log.mjs <kanbanDir> --dry-run` — preview a one-time legacy board-log migration. See [Kanban](../extensions/pi-kanban/README.md) before applying it.
- `agy-fleet-pane` — launch a provisioned Antigravity Fleet pane; see [Fleet MCP](../fleet-mcp/README.md) for the identity and access boundaries.

## Compatibility forwarders

- `pi-agents-pane` — executable forwarder to [`../agent-hub-pane/pi-agents-pane`](../agent-hub-pane/README.md).
