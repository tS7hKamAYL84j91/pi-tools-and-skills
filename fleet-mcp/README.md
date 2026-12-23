# Fleet MCP

Standalone MCP gateway for operator-authenticated external principals in one configured workspace, with opt-in access to native Pi agents. It reuses Agent Hub's external-agent registrar and the existing Maildir transport; it does not depend on the Pi extension lifecycle.

## Build and run

```bash
npm ci
npm run build:fleet-mcp
# Example MCP client launch (stdio, no listener or network credential).
FLEET_MCP_CONFIG='{"workspaceAlias":"main","workspaceRoot":"/srv/pi/workspace","mailboxRoot":"/srv/pi/mailboxes","stateDir":"/var/lib/fleet-mcp"}' node dist/fleet-mcp/index.js
```

The build emits uniform ESM into ignored `dist/`; the runtime entrypoint is `dist/fleet-mcp/index.js`. Node 22 or newer is required. Protocol output uses stdout only in stdio mode; startup failures use stderr.

## Configuration

`FLEET_MCP_CONFIG` is a strict JSON object. Unknown fields fail startup.

| Field | Required | Contract |
|---|---:|---|
| `transport` | no | `stdio` (default), `http`, or `both` |
| `workspaceAlias` | yes | Alias accepted by every tool; never a filesystem path |
| `workspaceRoot` | yes | Absolute Agent Hub workspace path |
| `mailboxRoot` | yes | Absolute persistent external-Maildir root |
| `stateDir` | yes | Absolute private Fleet MCP state path |
| `listenHost` | no | `127.0.0.1`; HTTP refuses any other value |
| `listenPort` | no | `8787` by default |
| `mcpPath` | no | `/mcp` by default |
| `bearerToken` | legacy HTTP | At least 16 characters; provision through the deployment secret boundary |
| `principal` | no | Fixed stdio/legacy HTTP identity (`local-stdio` by default) |
| `httpPrincipals` | mapped HTTP | Nonempty array of `{principal, bearerToken}`; up to 100 unique principals and credentials; mutually exclusive with `bearerToken` |
| `nativeAgentId` | no | Real, live native reference ID granting its existing Agent Hub visibility; mutually exclusive with `nativeSession` |
| `nativeSession` | no | Operator-approved `{pid, sessionFile, cwd, visibility: "global"}` binding; absolute paths, positive PID, global root only. An unresolvable binding denies native access and is reported as `native: "unavailable"`; it does not fail the external service |
| `nativeWorkspaceScope` | no | Stdio-only operator grant for one lowercase namespace in the exact configured `workspaceRoot`. Cannot be combined with either native reference binding. With no native option, the gateway is external-only |
| `boundExternalId` | no | Stdio-only operator binding to a previously registered `ext-` UUID in this workspace. Requires the canonical mailbox and refuses both native reference options. No registration state needs to be seeded |
| `limits.pageSize` | no | Default 20, maximum 100 |
| `limits.maxTextBytes` | no | Default 32768 UTF-8 bytes |
| `limits.maxAckIds` | no | Default and maximum 100 |

Mount `workspaceRoot` and `mailboxRoot` according to the existing Agent Hub layout. `stateDir` must be writable and persistent; Fleet MCP creates it as `0700` and atomically writes `state.json` as `0600`.

`<workspaceRoot>/external-agents.json` stores each mailbox as a path **relative to
`mailboxRoot`** (`<id>/inbox`), so one manifest is valid for the host and for a
container that mounts the same tree under a different prefix. Readers resolve the
relative path against their own `mailboxRoot` and reject anything that escapes it
(`..`, empty or `.` segments, and absolute paths outside the root). An absolute
path is accepted only as a legacy entry already inside the reader's own root, and
nothing is rewritten on read. A manifest written by an older host still holds
absolute host paths; rewrite those entries to `<id>/inbox` on the host (or
re-register the agents) before a different-namespace reader can use them — the
service never repairs the manifest on its own.

HTTP exposes `POST /mcp`, `GET /healthz`, and `GET /readyz`. `/mcp` requires an exact bearer token comparison. Health and readiness contain no identity, path, or credential details.

## Identity and state

Caller identity never comes from tool arguments. Stdio uses the configured fixed `principal`. HTTP uses either the legacy fixed principal/token or the operator-provisioned `httpPrincipals` credential map. Each HTTP request selects a principal-bound gateway only after authentication; all share one serialized state store. The tools do not accept `client_key` or sender overrides. Provision credentials through the deployment secret boundary, never through tool arguments or shell command lines.

State schema version 2 stores registrations, generation-scoped send receipts and acknowledgement tombstones, unregister tombstones, broadcast snapshots, and outstanding send intents. Mutations reload state under `state.json.lock` and replace it atomically. If a process dies holding the lock, verify all writers have stopped before removing the lock; do not remove state or mailbox files. Unknown or corrupt versions fail closed. Unversioned and version 1 state are upgraded on the next mutation. Stop older writers before upgrading: they do not take this lock and may not read newer state. Deregistration retains mailbox history; re-registering creates a new agent ID and deduplication generation.

For an operator-managed mailbox, register it first, then pass the exact returned
ID as `boundExternalId` in a private, local stdio launch. Stop any gateway that
previously owned the registration before binding it. Use a dedicated `stateDir`.
A bound connection refuses tool-driven register/unregister, checks the same
unambiguous registration in a canonical workspace directory and a private
`<id>/inbox` not shared with any other entry in that workspace. It fails closed
if the entry is revoked or replaced even under the same label.
This binds mailbox access only; it does not reserve a lead name or prove a pane
is running. No tools accept a caller-supplied binding.

## Native interoperability

Native access is **host-first**, using the same user/home/PID namespace as Pi. The registry is `~/.pi/agents`; reading it never reaps agents, changes permissions, or repairs records. `nativeAgentId` must resolve to a valid, live, fresh native record. The existing `canSee(reference, target)` predicate filters native discovery, send and broadcast identically. A global/root requester sees scoped targets too, as in Agent Hub today. Missing/stale references fail closed. The file-backed Agent Hub registry is the only native backend.

For reload-safe access, an operator can replace `nativeAgentId` with `nativeSession`
using the verified reference's exact PID, absolute session file, absolute working
directory, and explicit `visibility: "global"`. Every query requires exactly one
matching live-process registry record, a fresh heartbeat, and global visibility
with no parent. The native ID and display name are not identity anchors. A
same-process `/reload` can replace the registry ID without changing this grant;
a missing reference temporarily reports unavailable and recovers when it returns.
Duplicate matches (even stale ones), changed scope, and identity mismatches fail
closed. Scoped references must retain ID binding because their family permissions
are ID-dependent. Process replacement/reboot still requires operator rebinding;
this does not grant automatic authority to a new process or a same-name agent.
Registry records remain trusted same-user local metadata, not cryptographically
authenticated identities.

An operator-provisioned stdio process can use `nativeWorkspaceScope` when no Pi
lead exists to reference. The operator's grant can discover and send to fresh,
parentless Agent Hub registrations with explicit global visibility in that exact
workspace. The namespace must match the launch metadata (or the root's declared
lead label). A namespace claim alone grants nothing. No pane is required, and
running Pi without Agent Hub does not register a native peer. Visible native peer
names, including headless peers, cannot be claimed by external registration. Private
RPC children, display-name-only matches, and other workspaces or namespaces are
excluded. This setting grants routing, not a declared lead name, mailbox
ownership, or global native visibility. It is never accepted from tool arguments
or enabled for HTTP.

Native recipients must already have a Maildir inbox. Configure opted-in native Pi sessions with `PI_PANOPTICON_EXTERNAL_WORKSPACE_ROOT` matching Fleet's host `workspaceRoot` and `PI_PANOPTICON_EXTERNAL_MAILBOX_ROOT` matching `mailboxRoot` (legacy `PI_PANOPTICON_*` names are retained). Agent Hub refreshes that validated source before peer tools resolve names, so registration/removal is visible without restarting sessions. Defaults retain the native session's workspace and standard persistent mailbox root. These settings require operator approval; Fleet never changes them.

A configured native grant that cannot be resolved (stale PID, replaced process,
revoked scope) is a **denied grant, not a backend outage**: native peers are
withheld, every external agent this process serves stays reachable, and
`fleet_status` reports `native: "unavailable"`. `/readyz` reflects the external
service only. Identity is never re-bound to a name or a display label, because a
free-name claim would hand Fleet's native visibility to whichever process holds
the name; recovering native access requires operator rebinding.

Messages retain the legacy sender label and may carry additive `senderId` metadata. Fleet exposes the canonical ID when present; unresolvable legacy native labels have `sender_id: null`. Maildir provenance is still not cryptographic authentication (`authentication_confidence: unknown`).

A container with only external mailbox/workspace mounts is **not native-integrated**. Do not mount a host registry and run foreign-namespace PID checks or claim it ready. Host supervision and later private-ingress/container integration remain separate deployment work.

## Tools

- `fleet_register_external(workspace, display_name)`
- `fleet_agents(workspace)`
- `fleet_send(workspace, recipient_id, text, idempotency_key, correlation_id?, type?, in_reply_to?)`
  — `correlation_id`, `type` (`message` | `request` | `reply` | `notification`), and
  `in_reply_to` are descriptive metadata only: they never trigger execution, permissions,
  scheduling, or workflow transitions. They are stored in the Maildir envelope and returned
  by `fleet_inbox` as `type` / `in_reply_to` / `correlation_id`.
- `fleet_broadcast(workspace, text, idempotency_key, filter?)`
- `fleet_inbox(workspace)` — sorts pending filenames, then reads only enough valid messages to fill the page. Acknowledgements validate only the requested files.
- `fleet_ack(workspace, message_ids)`
- `fleet_status(workspace)`
- `fleet_unregister_external(workspace, agent_id)`

Successful responses place the value under `structuredContent.result` and mirror it as JSON text. Errors expose only stable code, retryability, and an opaque request ID.

Send and each broadcast recipient hold an intent with the exact Maildir filename before publishing. Retrying the same key can recover a receipt if that file is still new or acknowledged. If delivery cannot be confirmed (for example, the recipient already pruned the file), `DELIVERY_UNCERTAIN` blocks republication. Check with the recipient before deciding whether to send again under a new key.

Broadcast freezes at most 100 visible recipient IDs, excluding the sender. An optional case-insensitive name substring filters the initial snapshot. Retrying the same key/payload reuses successful receipts, retries known failures under current authorization, and never adds newly registered peers. Conflicting payloads fail with `CONFLICT`; results explicitly distinguish `complete` from `partial`.

## Validation

```bash
npx vitest run tests/fleet-mcp*.test.ts
npm run build:fleet-mcp
PI_FLEET_MCP_MCPORTER_SMOKE=1 npx vitest run tests/fleet-mcp-native.test.ts
```

The opt-in check invokes actual `mcporter@0.13.10` over HTTP against disposable registry/Maildir fixtures and native Agent Hub tool handlers: registration, discovery, both message directions, inbox/ack, both broadcast directions, and deregistration. It uses a generated credential in the child environment, not argv, and no live registry. It requires `npx`/mcporter availability (or npm access) and is not a production EO/LLM or private-ingress claim.

## Antigravity skill

The [Pi Fleet plugin](agy/plugin.json) supplies an
[explicit messaging skill](agy/skills/pi-fleet/SKILL.md) for `agy`. It does not
install a server or add hooks. It requires separately provisioned Fleet MCP tools
and a workspace alias; validating the plugin does not provision sign-in or MCP.
For an operator-approved workspace, copy the plugin directory into the
workspace (not a symlink), list its relative path in Antigravity's
[workspace discovery manifest](https://antigravity.google/docs/customization-discovery/)
`.agents/plugins.json` as `{"entries":[{"path":"relative/plugin/path"}]}`, and
add `mcp_config.json` to that plugin copy:

```json
{
  "mcpServers": {
    "fleet": {
      "command": "/absolute/repo/scripts/agy-fleet-pane",
      "args": ["--mcp"]
    }
  }
}
```

Use the [managed pane launcher](../agent-hub-pane/README.md#managed-antigravity-panes)
with the installed sign-in. The MCP entrypoint refuses outside that live `agy`
process tree and derives the workspace alias and bound mailbox from the private
descriptor. It does not read credentials. Configure no registration or inbox
hook; use the skill explicitly. Jim must approve any trust prompt for that
exact workspace. Signed-in workspace discovery and tool calls require a real
acceptance receipt; the disposable fixture uses an MCP SDK client instead.

## Explicit limits

No deployment logic, Tailscale configuration, credential provisioning, or cursor pagination. The state lock does not make registration, delivery, or acknowledgement atomic across the state store and Maildir. No exactly-once guarantee is made. Automations owns mounts, secret injection, private ingress, supervision, and approved live smoke tests.
