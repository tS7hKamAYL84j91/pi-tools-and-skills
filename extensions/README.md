# Extensions

One directory per Pi feature. Each package owns its `README.md`, `package.json`,
and `index.ts`, and can be installed on its own.

```bash
pi install /absolute/path/to/extensions/<package>
# or from this repository:
make setup-package PACKAGE=<package>
```

| Package | Responsibility |
| --- | --- |
| [`pi-abbs`](pi-abbs/README.md) | Opt-in fleet board context and notices |
| [`pi-agent-hub`](pi-agent-hub/README.md) | Peer discovery, messaging and health |
| [`pi-subagents`](pi-subagents/README.md) | Local RPC workers and child lifecycle |
| [`pi-automations`](pi-automations/README.md) | Pi-hosted scheduling and workspace context |
| [`pi-boost`](pi-boost/README.md) | Prompt-scoped model switching and restoration |
| [`pi-context-focus`](pi-context-focus/README.md) | Opt-in reversible request view for duplicate inspection output |
| [`pi-file-watch`](pi-file-watch/README.md) | Explicit, bounded file notifications |
| [`pi-goal`](pi-goal/README.md) | Owned goal execution and local completion hook |
| [`pi-kanban`](pi-kanban/README.md) | Optional human task overview |
| [`pi-matrix`](pi-matrix/README.md) | Human-facing Matrix transport |
| [`pi-ollama-models`](pi-ollama-models/README.md) | Local Ollama model discovery |
| [`pi-team-workflows`](pi-team-workflows/README.md) | Bounded consult, debate and research |

Shared code lives in [`../lib`](../lib/README.md). Extensions must not import
another extension's internals; use documented tools, commands or session events.
