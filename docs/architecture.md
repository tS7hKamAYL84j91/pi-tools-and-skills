# Architecture boundaries

For usage, see the [package guides](../extensions/README.md); for historical
rationale, see the [decision log](decisions.md).

## Architecture at a glance

```mermaid
flowchart TD
    human["Operator / human"]
    client["External MCP client"]
    sidebar["Hub sidebar · Zellij pane controls"]
    fleet["Fleet MCP · standalone gateway"]

    subgraph pi["Pi session · enabled extensions"]
        hub["Agent Hub · peer registry and Maildir"]
        channels["Matrix / AgentMail · human channels"]
        voice["Voice · local speech, isolated dialogue or reviewed desktop handoff"]
        automation["Automations · schedules and approvals"]
        subagents["Subagents · worker admission and sessions"]
        goal["Goal · session state and completion gate"]
        optional["Other extensions · Boost, File Watch, Ollama Models, Kanban"]
    end

    standing["Independent Pi sessions in Zellij"]
    workers["Bounded local RPC workers"]
    hook["Workspace-local validation hook"]

    human --> sidebar
    sidebar -->|starts and manages panes| standing
    human <-->|desktop audio| voice
    channels <-->|optional authenticated Matrix audio| voice
    human <-->|configured messaging| channels
    channels <-->|shared messaging tools| hub
    client -->|authenticated MCP| fleet
    fleet <-->|shared registrar and Maildir| hub
    automation -->|eligible scheduled prompts| hub
    subagents -->|launches| workers
    goal -->|runs to verify completion| hook
```

Arrows show runtime interactions, not code imports or grants of authority. In
particular, messages are not approvals, a sidebar pane is not an RPC worker,
and Automations runs inside Pi. Native messaging uses Agent Hub registration;
external agents join via the external registrar. Neither route requires a Zellij pane. Shared code in `lib/` supplies primitives, not
another runtime service. The table below is the full ownership map.

## Responsibility and state ownership

| Owner | Authority | Boundary |
| --- | --- | --- |
| [Agent Hub](../extensions/pi-agent-hub/README.md) | Peer registry, health and Maildir messaging | Preserves transport-supplied provenance; peer messaging grants no authority |
| [Subagents](../extensions/pi-subagents/README.md) | Local RPC workers, admission/routes, profiles and owned native-session references | Optional read-only Hub identity; the bounded parent channel grants no approval or human-relay rights |
| [Hub sidebar](../agent-hub-pane/README.md) | Independent Zellij agent panes; shared keyboard/MCP operations | Optional loopback MCP capability pinned to one startup tab; autonomous New, human-confirmed Close, no fleet supervision |
| [Goal](../extensions/pi-goal/README.md) | Session-bound `goal.json`, driver token/generation/revision | `GOAL.md` is a projection; source files and native sessions remain intact |
| [Automations](../extensions/pi-automations/README.md) | Schedule files, slot admission, approval and workspace context | Runs inside Pi; no independent background scheduler |
| [Kanban](../extensions/pi-kanban/README.md) | Append-only typed `board.events.jsonl` | Task Markdown is derived; live views and JSON export are read-only |
| [Spark voice app](voice-conversation.md) | [Standalone desktop entry](../voice-app/index.ts) owns audio and the shared turn manager; [pi-voice](../extensions/pi-voice/README.md) is an optional reviewed reasoning bridge. | Offline demo runs without Pi or Matrix. Normal Pi submission requires per-turn review. Existing Pi-hosted lab remains tool-free. Matrix owns its own admission and transport; text and attachments bypass Voice. |
| [Boost](../extensions/pi-boost/README.md) | In-session lease and model restoration | Restore on settlement rather than interrupting work; failed restoration blocks further dispatch |
| [Matrix](../extensions/pi-matrix/README.md) | Human-facing transport and attachment cache | Trusted-sender filtering and bounded media handling; input remains untrusted |
| [AgentMail](../extensions/pi-agentmail/README.md) | Email ingress, mark-as-read and opt-in outbound for a provisioned root | Reuses Hub notification, `message_read` and `message_send`; pinned outbound correspondent; separately opted-in, authenticated operator instructions; on-demand, bounded downloads to private temporary files; no approvals or automatic relay |
| [File Watch](../extensions/pi-file-watch/README.md) | Explicit watcher configuration and runtime subscriptions | Validated path/symlink policy; no implicit workspace sweep |
| [Ollama Models](../extensions/pi-ollama-models/README.md) | Live Ollama provider catalog; explicit sync exports the Ollama entry to `models.json` | Operator-selected executable; caller command/path overrides are inert |
| [Project Web](../extensions/pi-project-web/README.md) | Foam navigation, Git-backed notes and one replaceable evidence snapshot | Read-only by default; separate write/manage/recall/capture opt-ins; attribution is not authentication; evidence grants no authority |
| [Fleet MCP](../fleet-mcp/README.md) | MCP receipts and external-client state | Gateway authorization; backend adapts existing registrar/transport |

Deployment, secrets, residency, schedule defaults, and live capabilities are
operator-owned. See [AGENTS.md](../AGENTS.md) for the project’s Kanban policy.

## Dependencies and public boundaries

- `lib/` provides shared contracts and infrastructure, not extension orchestration.
  [Its consumer inventory](../lib/README.md) explains retained single-consumer
  primitives. Tests do not count as production consumers.
- Extension-private helpers stay beside their owner.
- Shared libraries never import extension runtime or tests. Extensions do not
  import another extension's internals; explicitly public `extensions/*/lib/`
  contracts are the permitted cross-extension seam.
- Cross-extension state access uses documented APIs, tools or session events,
  not parsing another extension's private state files.
- Spawned helpers use a sanitized environment (`lib/child-env.ts`) that strips
  Matrix and AgentMail credentials and ambient sidebar/parent capabilities by default. Only the
  owning Subagents launcher provisions its parent reply channel; standing launches
  do not inherit it.
- `lib/agent-profiles.ts` is the simple shared specialist-file contract.
  `pi-subagents/lib/session-lineage.ts` is the public native-snapshot seam for
  workers and standing bootstrap. Explicit forks retain model-visible context,
  not private extension approvals/ownership; they do not isolate the working tree.
  Sidebar forks require published native leaf/freshness metadata and revalidation;
  ordinary projection/rendering still performs no transcript reads.

## Persistence and confinement

Atomic replacement (`lib/file-persistence.ts`) protects readers from partial
files; it does **not** serialize concurrent read/modify/write. Use an advisory
lock or the owning transaction where writers compete. Event appends and Kanban
compaction share the board lock. Preserve history, backups, ownership checks,
and partial-success reporting.

`ConfinedStore` validates authorized roots, path components and regular-file
requirements; it rejects symlinks and validates deletion batches before mutation.
External Automations workspaces require explicit authorized-root metadata.
These are check/use defenses, not kernel-level race-free filesystem guarantees.
Private registry and Maildir state retain their permission and confinement checks.

## Execution and completion

- **Goal:** one locally owned driver; revision/token checks guard replacement,
  and edits or cancellation invalidate stale verification. No implicit TTL/PID
  takeover. A bounded local hook must exit zero to complete. Authorized agents
  may amend it, so its result is not independent operator approval.
- **Kanban:** completion revalidates under the board lock and honors only the
  operator-configured gate. Reads do not compact the log.
- **Automations:** slot admission and approval share durable identity. Reserved,
  admitted, and uncertain deliveries block automatic duplicates. A void host
  send is not proof of delivery and does not replace approval where required.
- **Subagents:** admission counts live and pending processes, not just active
  turns; protocol errors do not prove OS exit. History and resume bind to the
  exact owning session, not its forks. Uncertain old PIDs block resume.
  Notifications, settlement, and queued prompts do not prove completed work.

## Validation by purpose

| Check | Protects |
| --- | --- |
| `npm run check` | Namespace/template safety, types, lint, unused code and type coverage |
| [API contracts](../tests/architecture/api-contracts.ts) | Dependency direction, extension isolation and cycles |
| [Library layering](../tests/architecture/lib-layering.ts) | Production consumers, pure core and inward dependencies |
| State, confinement, Goal, Kanban and tool-contract suites | Permissions, authority, transactions, truthful outcomes |
| [Runtime boundaries](../tests/architecture/runtime-state-boundaries.ts) | Includes a guard against synchronous peer-registry reads inside Agent Hub render closures |
