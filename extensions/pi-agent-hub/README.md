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
| `message_read` / `message_send` | Read inboxes, including configured federated messages, and send via registered channels. For agent-to-agent replies use `agent_send`, not `message_send`. |
| `agent_send` / `agent_broadcast` | Send directly to a local peer or exact configured federated address. Broadcast is local only. |
| `agent_peek` / `agent_status` | Inspect local activity and health; list opted-in federated addresses and delivery observations separately. Local `agent_status` includes aggregate counts for actionable states and pending messages. |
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
- `/send <name> <message>` — send a direct peer message from the command line, including to an exact configured federated address.
- `/panopticon-reconcile on|off` — toggle reconciliation follow-up notifications.
- `/agent-list-mode` and `/agents-mode` — adjust agent list display mode.

## SSH federation (opt-in)

[Architecture diagram and two-machine test](../../docs/agent-hub-federation.md). SSH implements the `FederationTransport` interface; it is currently the only installed adapter.

By default Agent Hub is local only. On each host, install the same extension
and configure the restricted receiver for each incoming route. Follow the
[launch configuration and receiver contract](../../docs/agent-hub-federation-interface.md):
set `PI_AGENT_HUB_FEDERATION_CONFIG` only for the participating native Pi root
session, pointing at a private `0600` JSON file with `self`, `outbound`, and
`inbound`. The agent part of `self` must match the native root's active local
registry name in lowercase at startup (`Gravitas-Pending` → `spark/gravitas-pending`). Renaming a mismatched root later cannot
activate federation; renaming a matched root away from the configured name
blocks federation. Use distinct host labels, a dedicated source key for each route, a
pinned host key in a private `known_hosts` file, and a receiver-owned private
Maildir per incoming route. The receiver descriptor and the receiving session's
`inbound` entry must match. Launch or reload each root with its own config;
project settings and scoped children do not enable federation.

- `agent_peek` lists configured outbound addresses (for example `mac/researcher`),
  not a copy of the other host's registry. Send using `agent_send` or `/send`
  with the exact address. If that address also claims a local route, neither
  route is used. Bare names keep their local meanings.
- For a new message, call `message_read` after the usual unread notification.
  `agent-federation` records include the configured qualified `from` and the
  receipt reference as `id`, never a local `senderId` or operator approval.
  Reply to `from` with `agent_send`; the reverse route must also be configured.
  Federation accepts plain UTF-8 text up to 4 KiB. It does not carry attachments
  or the optional local `type`, `inReplyTo`, and `correlationId` fields.
- `agent_status` reports federation separately from local process health. A
  confirmed receipt is `reachable`, an uncertain attempt `unconfirmed`, and
  a delivery observation older than five minutes `stale`. Before a send, the
  route is `unknown`; there are no network probes. No remote activity, PID,
  private path, process control, forwarding, human channels, or broadcast is
  exposed through federation.
- A matching SSH receipt confirms durable acceptance by the remote inbox, not
  that the agent read the message or ran anything. An unconfirmed send may
  already be delivered. Do not resend it as a new message: call `agent_send`
  with the exact same `name` and `message` and set `retryReference` to the
  unconfirmed receipt reference. Hub keeps up to 64 such references in memory
  for that session; retry is not available after reload or from a local route.
  There is no durable outbound queue or automatic retry. The receiver
  deduplicates replays even after a read. Retain the route Maildir's `cur`
  entries as replay records; do not put it
  under native Hub's ephemeral registry or prune it as a local inbox. A crash
  after acknowledging a read but before the tool returns can leave the message
  only in `cur` for operator recovery.

Verify each direction with `agent_peek`, `agent_send`, and then `message_read` on
its recipient, comparing the receipt reference and qualified `from`. From the
repo root, run the isolated two-host SSH smoke test with
`bash tests/agent-hub/federation-docker/run.sh`. To revoke an incoming route,
remove its forced-command key on that receiver; remove the
paired outbound configuration and reload. To roll back the extension feature,
remove the launch environment variable and reload; preserve existing incoming
mail and receipt files for recovery.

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
