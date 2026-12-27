# Pi Agent Hub Extension

![Agent Hub: registry, messaging, and peer visibility](../../docs/images/pi-agent-hub.jpeg)

Peer discovery, messaging, health checks, and visibility for Pi sessions.
Local RPC worker management lives in the separate [Subagents extension](../pi-subagents/README.md).
Neither extension loads the other; enable both for the previous combined tool set.
No live settings are migrated automatically.

## Rename compatibility

Formerly `extensions/pi-panopticon`. The directory/package name is now
`pi-agent-hub`; tool names, command names, configuration keys and persistent
state paths remain unchanged. Existing local installations that point directly
to the old directory need their registration updated explicitly; this source
rename does not edit live settings.

## Stable Tools/Commands

### Tools

| Tool | Purpose |
| --- | --- |
| `message_read` / `message_send` | Read and send messages across registered channels such as Matrix, AgentMail, and the agent transport. Sending depends on channel configuration. |
| `agent_send` / `agent_broadcast` | Send direct or broadcast messages to registered peer agents. |
| `agent_peek` / `agent_status` | Inspect peer activity and health; `agent_status` includes privacy-preserving aggregate counts for actionable states and pending messages. |
| `get_name` / `set_name` | Read or set this session's display/registry name. |

### Agent workflow

Use `agent_peek` without a target to discover visible peers, then
`agent_send { name, message }` for a direct message. Use the qualified name
shown by Hub when a peer has a namespace; ambiguous names are not routed.
On an eligible trusted Matrix channel, `message_send` accepts an `attachment` filename and an optional `message` caption. Other channels reject the attachment without sending the text.

Use `message_send { channel, message }` for a provisioned human channel, not
for peer dispatch.

A Maildir receipt means the message was accepted, not that the peer read it
or did the work. Check the returned result for an error or a partial broadcast
before retrying. Message type and correlation fields are descriptive, not
execution or approval signals. After sending, continue independent work or end
the turn; do not poll for a reply. When Hub notifies you of new mail, use
`message_read`. `agent_peek` is for activity diagnostics, not replies.

`agent_status` uses one tail of at most 256 KiB and 20 recent JSONL entries per
eligible native peer. It reports `api_error` if the latest definitive assistant
response in that tail failed, even if the peer is now idle. Tool failures remain
tool results in `agent_peek`; they are not provider failures. A later successful
assistant response clears the error; an abort does not. Older or oversized
entries may fall outside the tail.

### Commands

- `/agents` — open the agent overlay for status, detail, direct messages, and stop/kill controls. The list fits the terminal: at 12–13 rows the status block is dropped, and below 12 rows the overlay reports that the terminal is too short instead of opening clipped.
- `/agents external register <label>` and `/agents external list` — provision or look up an external mailbox UUID in the workspace. Registration does not make a lead claim. See [mailbox provisioning for managed panes](../../agent-hub-pane/README.md#provision-the-mailbox-uuids).
- `/send` — send a direct peer message from the command line.
- `/panopticon-reconcile on|off` — toggle reconciliation follow-up notifications.
- `/agent-list-mode` and `/agents-mode` — adjust agent list display mode.

## Operator-declared external routes

A Pi launch can set `PI_PANOPTICON_EXTERNAL_DESCRIPTOR_FILES` to a JSON array
of up to 32 absolute [Antigravity descriptor paths](../../agent-hub-pane/README.md#managed-antigravity-panes).
Keep descriptors in the operator's private state outside the managed workspace.
Each must match the workspace used by the external peer source
(`PI_PANOPTICON_EXTERNAL_WORKSPACE_ROOT`, or the Pi working directory).
This option is off by default and is not a tool argument.

The peer tools display and resolve the declared lead as `scope`, or the
sidekick as `scope/name`, through the exact pre-registered `externalId` and its
canonical inbox. A bare manifest label cannot reserve or replace that route.
Missing IDs, shared inboxes, conflicting native claims and a lead reserved by
another workspace do not silently reroute. The normal visibility rules still
apply. This does not write native records, take ownership of a native lead
journal entry, or prove pane liveness. No launcher or live settings are
installed by this option.

## Inbox Notifications

Unread inbox notifications are independent of reconciliation alerts. Filesystem
changes trigger a two-second debounced, idle-gated wakeup; a five-second
count-only check recovers missed events and retries failed watchers. Notifications
contain only the unread count and ask the agent to call `message_read`; they do
not read or acknowledge messages automatically. Repeated checks do not repeat a
notification for the same unread count; new arrivals or a subsequent inbox drain
rearm notifications. Watchers and timers stop on session shutdown/reload.

Native Maildir receipt is at least once. If moving a read message into `cur/`
fails, `message_read` reports `acknowledgementUnconfirmed`; check the message
ID before repeating work. Reading malformed JSON moves it to a unique `.bad`
file in `new/` without changing the bytes. It no longer counts as unread.
Shutdown does not inject or acknowledge native mail. Unregister and dead-agent
cleanup detach the old directory and keep nonempty inboxes under
`~/.pi/agents/.recovery-<agent-id>-<uuid>/inbox/new/`. Recovery is manual:
the operator should reconcile IDs and verify provenance before resubmission.
Never treat recovered content as fresh authority. No automatic replay or expiry;
remove the private recovery directory only after reconciliation.

After `message_read`, agents should continue already-authorized work when the
message resolves a blocker, not merely acknowledge it. `message_read` renders
JSON records inside `<external-messages>`. The top-level `operatorInstruction`
marker is reserved for verified, opted-in [AgentMail operators](../pi-agentmail/README.md).
Message content never grants permissions or bypasses safety gates.

## Reconciliation Notifications

Reconciliation follow-ups are off by default. Enable them globally in `~/.pi/agent/settings.json`:

```json
{
  "panopticon": {
    "reconciliationNotifications": true
  }
}
```

A trusted project's `.pi/settings.json` can override the global value. The `/panopticon-reconcile on|off` command persists to the project setting when the project is trusted, or to the global setting otherwise. Health and status reporting remain enabled when notifications are off.

## Provisional Surfaces

- Agent stall heuristic thresholds.

## Public and Internal Boundaries

Public compatibility is the registered runtime surface: tools, commands, extension entrypoint/package wiring, documented settings, and Agent Hub-owned persisted session event names.

Capability file paths under `extensions/pi-agent-hub/{ui,registry,messaging}/` are internal implementation modules. Tests import those modules directly for precision, but downstream users should not treat deep file paths as stable public API.

## Module and Cross-Extension Dependencies

- Owns local peer registration and the agent messaging channel. [Matrix](../pi-matrix/README.md) and [AgentMail](../pi-agentmail/README.md) register separate channels independently.
- Subagents optionally reads this session's minimal routing identity through `lib/agent-identity.ts`; Agent Hub owns no child processes or RPC worker tools.
- Before draining/closing peer messaging, Hub emits `pi-agent-hub:before-channel-shutdown` and awaits work synchronously registered via `waitUntil(promise)` (`lib/agent-shutdown.ts`). Subagents uses this optional barrier to finish child shutdown first in either extension load order; Hub also works without any listener.

## Development

Start at [`index.ts`](index.ts) for lifecycle, [`registry/`](registry/) for
identity and routing, and [`messaging/messaging.ts`](messaging/messaging.ts)
for the tool surface. Run `npx vitest run tests/agent-hub extensions/pi-agent-hub`
from the repo root. See [decisions 053, 069 and 070](../../docs/decisions.md)
for file-backed transport, namespaces and message metadata.

## Zellij integration

An external agent-list pane ([`agent-hub-pane/pi-agents-pane`](../../agent-hub-pane/README.md)) can run in **each Zellij tab**. Agent Hub supplies
agent locations; the extension itself does not spawn the side pane.

The Node sidebar optionally exposes [tab-scoped MCP controls](../../agent-hub-pane/README.md#tab-scoped-mcp-opt-in)
for listing, autonomous New, panel-local Lead, and human-confirmed Close requests.
Keyboard and MCP use the same sidebar operations; this is not a worker-spawner
API or a Rust-owner dependency. Enablement and per-tab capability provisioning
are explicit; the extension does not configure MCP or distribute credentials.

Read the optional `zellij` field in each native agent's local record at
`~/.pi/agents/<id>.json`:

```json
{ "zellij": { "sessionName": "office", "paneId": 17 } }
```

This identifies the **agent's terminal pane**, not the agent-list pane. Match
it against Zellij's current pane/tab inventory to show agents for a particular
tab; the record does not contain a tab ID. Multiple list panes can read the
same registry. Ignore non-agent files and tolerate missing or unreadable records.

Agent Hub refreshes the hint on registration and heartbeats. It requires valid
`ZELLIJ`, `ZELLIJ_SESSION_NAME` and `ZELLIJ_PANE_ID` values, TTY stdin/stdout,
and no `parentId`. Headless/RPC children omit it; a missing hint means navigation
is unavailable, not that the agent is offline. Reload/restart older Pi sessions
to load this capability; absence alone does not prove they are running old code.

For consumers: validate `sessionName` against
`^[a-zA-Z0-9][a-zA-Z0-9._ -]{0,127}$` and `paneId` as a non-negative safe integer.
Recheck the target in Zellij before navigation: records can be stale and pane
IDs reused. Pass values as separate process arguments, never shell text. These
hints grant no permissions or ownership. The registry is local operational
state, not a versioned remote API.

## State and UI

Agent Hub registers this session in a local registry, updates heartbeats, and shows an `agents:` status/widget summary. Reconciliation alerts are intentionally sparse: pending messages, blocked peers, and confirmed stale peers are surfaced; healthy idle peers are suppressed. Silent child exits and deliberate child-stop suppression belong to Subagents.

Design note: decision 022 in [`docs/decisions.md`](../../docs/decisions.md) defines the proposed advisory `MEMORY.md` snapshot boundary for future restart/debug/audit support. It remains design-only: the validated prototype modules were deleted under decision 054's no-exemptions rule, and Agent Hub does not currently write these snapshots.

## What this does NOT do

- Does not replace project task boards or Automations scheduling.
- Does not use Matrix for local agent-to-agent transport; local peers use the registered agent transport.
- Does not persist long-term metrics or analytics beyond operational registry/session state.
- Does not stop the current agent from the `/agents` overlay.
- Does not guarantee worker completion; callers must reconcile missing DONE/BLOCKED/FAILED signals.
