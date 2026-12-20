# Find the Pi extension for your task

Start with the package README for commands, settings, install scope, and limits.
Use the [root setup guide](../README.md#set-up-pi) to choose user or project scope.
`make setup` enables only Agent Hub, Subagents, and Goal plus shared prompts and skills.
AgentMail, Automations, File Watch, and Kanban are project-scoped in the setup helper; use an explicitly trusted project install for them. Installing a transport does not provision a channel.

| I want to… | Package guide |
| --- | --- |
| Find peers, check their health, or send a peer message | [Agent Hub](pi-agent-hub/README.md) |
| Delegate a bounded task to a local RPC worker | [Subagents](pi-subagents/README.md) |
| Run a goal and verify completion with a local hook | [Goal](pi-goal/README.md) |
| Schedule work or manage workspace context | [Automations](pi-automations/README.md) |
| Give a human an overview of active tasks | [Kanban](pi-kanban/README.md) |
| Speak to Pi locally or through an authenticated audio bearer | [Voice](pi-voice/README.md) |
| Receive or send messages through a configured Matrix channel | [Matrix](pi-matrix/README.md) |
| Receive email, opt in to operator instructions and attachment downloads, or enable replies through Agent Hub | [AgentMail](pi-agentmail/README.md) |
| Get notified when explicitly watched files change | [File Watch](pi-file-watch/README.md) |
| Switch models for a prompt and restore the previous model afterward | [Boost](pi-boost/README.md) |
| Search, activate and manage shared Git-backed Markdown notes with Foam | [Project Web](pi-project-web/README.md) |
| Discover local Ollama models in Pi | [Ollama Models](pi-ollama-models/README.md) |

## Maintain a package

Start with its `package.json` and `index.ts`. For a quick offline import check,
run `make check-package-imports PACKAGE=extensions/pi-goal` from the repo root,
substituting your package path. This resolves imports without running hooks; it
does not verify registration or live integrations. See the [test guide](../tests/README.md)
for focused tests and the [architecture boundaries](../docs/architecture.md) for
ownership. Keep shared code in [`lib/`](../lib/README.md); do not import another
extension's internals.
