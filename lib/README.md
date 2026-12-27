# Shared contracts and infrastructure

Keep extension orchestration beside its owner. Keep common persistence,
confinement, process and transport primitives here. Tests are not consumers,
and two files within one extension are not evidence of cross-extension reuse.
The inventory below records those distinctions instead of pretending every
module has multiple independent owners.

## Production consumer inventory

| Modules | Consumers / reason to keep central |
| --- | --- |
| `agent-api.ts`, `agent-registry.ts`, `agent-names.ts` | Agent lookup and identity for Agent Hub, Subagents, transports and Fleet |
| `agent-profiles.ts` | Named specialist Markdown profiles; user/trusted-project discovery shared by Subagents and standing-agent creation |
| `agy-pane-descriptor.ts` | Private operator declaration shared by the Antigravity launcher and Agent Hub route projection; no runtime or mailbox mutation |
| `agy-pane-presence.ts` | Read-only Linux process-generation/terminal receipt shared by the launcher and Node Zellij sidebar |
| `agent-identity.ts` | Read-only, session-matched routing identity for optional Subagents/Agent Hub integration; no messaging transport or registry lifecycle |
| `agent-shutdown.ts` | Optional event contract: child owners register shutdown work before Hub drains/closes peer messaging; no shared worker state or implementation imports |
| `retire-mailbox.ts` | Agent Hub unregister, Maildir cleanup and orphan reaping detach inactive mailboxes and retain unread files for manual recovery |
| `message-transport.ts`, `maildir.ts` (under `transports/`) | Agent Hub, AgentMail, Matrix and Fleet transport contracts/adapters |
| `file-lock.ts`, `file-persistence.ts`, `pi-settings.ts`, `private-local-mode.ts` | Multiple extensions, Fleet applications and shared stores |
| `confined-store.ts`, `confined-store-security.ts`, `path-inside.ts` | Automations stores and shared path/config primitives; keep the security boundary central, not copied into consumers |
| `gate-command.ts`, `runtime-child-process.ts`, `child-env.ts` | Goal/Kanban verification shares bounded child execution and cancellation. `child-env.ts` also strips credentials (including `HUB_SIDEBAR_TOKEN`) for Subagents workers; trusted gate opt-outs remain explicit |
| `secret-redaction.ts` | Goal diagnostics and trusted-gate output |
| `tool-result.ts`, `tui-confirmation.ts`, `toggle-command.ts` | Multiple extension tool/UI surfaces |
| `automations-config.ts`, `automations-types.ts` | Automations and Agent Hub public configuration boundary |
| `automations-slot-state.ts` | Per-task delivery receipts, replay protection and retention shared by Automations and Agent Hub approval decisions |
| `automations-run-state.ts`, `automations-paths.ts` | Run state, decision history, budget counter and task lock shared by the scheduler and approval inbox |
| `automations-schedule-target.ts` | Schedule field parsing for the scheduler and Agent Hub target and budget checks |
| `automations-approval-inbox.ts` | The approval-inbox on-disk contract (path, v1 schema, parsing, read/write, principal rule) shared by the Automations scheduler that parks/decides/prunes artifacts and the Agent Hub view that lists and decides them for one agent |
| `automations-governance.ts` | Automations governance and its public type facade; policy/config primitive, not scheduler orchestration |
| `session-log.ts` | Agent Hub registry and UI consumers; generic Pi-session reader/redactor |
| `completion-signal.ts`, `task-brief.ts` | Agent Hub/Subagents protocol contracts; pure data/parsing, no extension runtime state |

## Intentional single-consumer infrastructure

These remain central for a concrete infrastructure responsibility, not because
their tests create a second caller:

- `event-log.ts` — Kanban's transaction consumer (`board-transactions.ts`) delegates generic lock-held
  append behavior to this persistence primitive; the typed codec contract is used by `board-events.ts`.
- `voice-app.ts` — neutral Spark application lifecycle for the standalone launcher and explicitly composed reviewed Pi plug-in.
- `voice-local.ts` — bounded subprocess I/O and local Whisper-compatible recognition and Piper synthesis, shared by the Spark app and Pi speech adapters.
- `voice-desktop.ts` — private FIFO desktop PCM endpoint, flow control and acknowledged interruption shared by the Spark app and legacy Pi binding.
- `voice-activity.ts` — local PCM frame sizes, echo suppression and pause-aware speech detection for continuous input.
- `voice.ts` — one turn manager for admitted bearers: lease, ordering, interruption,
  delivery and speech/reasoning ports. `pi-voice` binds Pi lifecycle and reasoning;
  Matrix retains device proof and credentials.

## Checks

`tests/architecture/lib-layering.ts` resolves local imports from production
extensions, libraries, scripts and both Fleet applications, excluding tests.
It checks this inventory, intentional single-consumer exceptions, pure core IO
restrictions and inward dependency direction. API/cycle and runtime safety
checks remain in the other architecture suites.
