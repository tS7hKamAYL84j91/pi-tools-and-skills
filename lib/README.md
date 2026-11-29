# Shared contracts and infrastructure

Keep extension orchestration beside its owner. Keep common persistence,
confinement, process and transport primitives here. Tests are not consumers,
and two files within one extension are not evidence of cross-extension reuse.
The inventory below records those distinctions instead of pretending every
module has multiple independent owners.

## Production consumer inventory

| Modules | Consumers / reason to keep central |
| --- | --- |
| `agent-api.ts`, `agent-registry.ts`, `agent-names.ts` | Agent lookup/identity shared by Team Workflows, Agent Hub, transports and Fleet; names also serve the shared agent API |
| `agent-profiles.ts` | Named specialist Markdown profiles; user/trusted-project discovery shared by Subagents and standing-agent creation |
| `agy-pane-descriptor.ts` | Private operator declaration shared by the Antigravity launcher and Agent Hub route projection; no runtime or mailbox mutation |
| `agy-pane-presence.ts` | Read-only Linux process-generation/terminal receipt shared by the launcher and Node Zellij sidebar |
| `agent-identity.ts` | Read-only, session-matched routing identity for optional Subagents/Agent Hub integration; no messaging transport or registry lifecycle |
| `agent-shutdown.ts` | Optional event contract: child owners register shutdown work before Hub drains/closes peer messaging; no shared worker state or implementation imports |
| `message-transport.ts`, `maildir.ts` (under `transports/`) | Matrix, Team Workflows, Agent Hub and Fleet transport contracts/adapters |
| `file-lock.ts`, `file-persistence.ts`, `pi-settings.ts`, `private-local-mode.ts` | Multiple extensions, Fleet applications and shared stores |
| `confined-store.ts`, `confined-store-security.ts`, `path-inside.ts` | Automations stores and shared path/config primitives; keep the security boundary central, not copied into consumers |
| `gate-command.ts`, `runtime-child-process.ts`, `child-env.ts` | Goal/Kanban verification and Team Workflows child execution; preserve shared cancellation/output boundaries. `child-env.ts` is the one credential-stripping boundary for spawned children (Subagents spawner and Team Workflows runtime substrate), including `HUB_SIDEBAR_TOKEN`, with the gate-command opt-out explicit |
| `secret-redaction.ts` | Goal diagnostics and trusted-gate output |
| `tool-result.ts`, `tui-confirmation.ts`, `toggle-command.ts` | Multiple extension tool/UI surfaces |
| `automations-config.ts`, `automations-types.ts` | Automations and Agent Hub public configuration boundary |
| `automations-run-state.ts`, `automations-paths.ts` | Automations scheduler run-state persistence plus the shared identifier/timestamp helpers it and the approval-inbox reader both use |
| `automations-approval-inbox.ts` | The approval-inbox on-disk contract (path, v1 schema, parsing, read/write, principal rule) shared by the Automations scheduler that parks/decides/prunes artifacts and the Agent Hub view that lists and decides them for one agent |
| `automations-governance.ts` | Automations governance and its public type facade; policy/config primitive, not scheduler orchestration |
| `session-log.ts` | Agent Hub registry and UI consumers; generic Pi-session reader/redactor |
| `completion-signal.ts`, `task-brief.ts` | Agent Hub/Subagents protocol contracts; pure data/parsing, no extension runtime state |

## Intentional single-consumer infrastructure

These remain central for a concrete infrastructure responsibility, not because
their tests create a second caller:

- `event-log.ts` — Kanban's transaction consumer (`board-transactions.ts`) delegates generic lock-held
  append behavior to this persistence primitive; the typed codec contract is used by `board-events.ts`.
- `declarative-discovery.ts` — Team Workflows paths consume generic layered discovery;
  parsing and execution stay in Team Workflows.
- `tui-overflow.ts` — Team Workflows rendering uses pure bounded-scroll/count cues.
- `automations-schedule-target.ts` — one production consumer (the shared approval-inbox
  reader) needs the schedule `TARGET_AGENT` lookup; it stays beside the approval-inbox
  contract rather than being copied into Agent Hub.

Team Workflows' `runtime-agent-messaging.ts` and `runtime-control-plane.ts` instead live
in `extensions/pi-team-workflows/`: their only production feature consumer is live-agent
role execution. Their adapter behavior is unchanged; `TeamStateManager` still
owns persisted runs. No compatibility facade or new state authority was added.

## Checks

`tests/architecture/lib-layering.ts` resolves local imports from production
extensions, libraries, scripts and both Fleet applications, excluding tests.
It checks this inventory, intentional single-consumer exceptions, pure core IO
restrictions and inward dependency direction. API/cycle and runtime safety
checks remain in the other architecture suites.
