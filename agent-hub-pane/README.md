# Agent Hub Zellij Pane

Compact, interactive terminal side pane for Zellij tabs. Shows the tab's lead agent and its namespace helpers from Agent Hub (`~/.pi/agents`).

An opt-in [native Rust index + fixed WASI view](shared/README.md) shares collection
across tabs and has its own opt-in controls. The MCP interface below belongs to
this Node sidebar; it does not require or expose the Rust/WASI owner.

## Usage

From the repository root, run `npm ci --omit=dev` before launching the pane.
The pane imports `@earendil-works/pi-tui` from this checkout’s runtime dependencies;
a global Pi installation does not provide it. Use `npm ci` if you also need test tools.

```sh
./agent-hub-pane/pi-agents-pane --scope <canonical-lead> [--registry <dir>] [--interval <seconds>] [--once] [--json] [--no-color] [--mcp-config <private-json>]
```

- `--scope <name>`: canonical lead name to display (matches `declared_name` or `name` fallback, plus any agents whose `namespace == scope`).
- `--registry <dir>`: override registry directory (defaults to `~/.pi/agents`).
- `--interval <sec>`: refresh cadence in continuous mode (default: 2 s, range: 0.25..3600). Input and resize handling stay responsive; the interval controls registry refresh, not action validation.
- `PI_AGENTS_PANE_INTERVAL`: env override of the default cadence (0.25..3600); an explicit `--interval` wins, unset or blank keeps the default.
- Startup and steady-state refresh read the registry without spawning Zellij queries. Valid terminal identity enables advisory controls only; actions/active confirmations still revalidate live focus, full pane identity and cwd. Unchanged frames emit nothing; small updates repaint only changed lines.
- `PI_AGENTS_PANE_STARTUP_DELAY`: seconds to pause automatic redraws after the initial frame (default: 20, range: 0..3600; `0` disables). Unset or blank uses the default. Initial interactive controls, keyboard/mouse and resize redraws remain immediate. At expiry the pane refreshes and starts normal polling. One-shot output is not delayed. Set this in the launcher environment; running panes require a restart.
- `--once`: render a single frame and exit.
- `--json`: emit JSON snapshot and exit (implies `--once`).
- `--no-color`: plain text output without ANSI colors.
- `--mcp-config <private-json>`: enable [tab-scoped MCP controls](#tab-scoped-mcp-opt-in); interactive mode only.

Exit codes: `0` success, `2` argument error, `3` registry unreadable.

## Interactive Controls (Zellij)

Footer: `n:new c:close l:lead q:quit` (`n+ c- l:lead q:quit` below 27 columns; read-only fallback: `q:quit`).

- **Select row**: `j` / `k` or Up / Down arrows.
- **Focus agent**: `Enter` or left mouse click. Uniquely targets the agent's pane in this tab/session. Reveals/raises hidden floating panes; focusing a tiled pane hides floating panes while agents continue running.
- **Create agent**: `n`, enter a name, press `Enter` to preview, then `Enter` or `y` to confirm. Starts an interactive `pi --name <name>` floating pane in this tab and project directory using Pi's default configured model. Known Matrix credential environment variables are removed and Matrix is disabled. Custom credential variable names may still be inherited from the Zellij server; do not expose secrets there.
- **Close pane**: `c`, verify pane number in prompt, press `Enter` or `y` within 5 seconds to confirm (`n` cancels). Performs a Zellij pane close.
- **Designate lead**: `l` sets the selected agent as the panel-local lead until exit.
- **Quit**: `q` or `Ctrl-C` exits and restores terminal state.

### Optional bootstrap (Node sidebar)

At the New confirmation, press **e** to enter an options JSON object, Enter to
preview, then a separate **y**/Enter to confirm. Blank JSON input resets defaults;
Escape cancels. The same fields are accepted by `hub_create_agent`:

```json
{"profile":"reviewer","initial_prompt":"Review the requested scope."}
```

Optional fields: `profile`, exact `model` (`provider/modelId`), `thinking`,
`initial_prompt` (1–4,000 characters), `fork: true`, `fork_entry_id` (inclusive),
`allow_context_model_change`, and `allow_project_profile`. Unknown fields fail.
Default New remains unchanged. Profiles use the shared [Subagents format](../extensions/pi-subagents/README.md#named-specialist-profiles);
user scope is the default, and reading project profiles requires explicit
`allow_project_profile: true` because a sidebar has no Pi host trust context.
No glob overlays or arbitrary argv/cwd/tab override are accepted.

Fork copies the lead's **published active native leaf**, not a guessed last disk
branch. It requires fresh leaf/session metadata from the updated Hub and a private
native source file; unpublished newer writes, source changes, model/provider
changes without explicit consent, and unknown cursors refuse before dispatch.
Private extension authority metadata is neutralized while visible history is
preserved. Fork is lineage and **shared cwd/working tree, not isolation**; prompt
cache benefits are provider-dependent. No automatic fork-on-decision workflow.

Optional bootstrap creates new `0600` native session/prompt artifacts in a private
standing-session directory under Pi's agent directory. Prompt bodies are passed
by file, never exposed in argv or injected as terminal keystrokes. These artifacts
are retained with history, not deleted as a side effect of Close. Ordinary
projection/rendering still never reads transcripts. The native Rust owner's
separate opt-in controls do not expose this Node/MCP bootstrap interface.

### Pending navigation

Zellij checks run asynchronously, with one action in flight. While checking,
`n` or selection movement cancels the pending action; `q` quits without waiting
for the metadata deadline. Additional action/confirmation keys are not queued.
Once an action has been sent, cancellation cannot undo it: the pane reports that
it is verifying the receipt. Registry identity, duplicate claims and confirmation
expiry are rechecked after metadata awaits, immediately before dispatch.

An existing modal inspection finishes and is discarded before a fresh action
inspection starts; the two never compete for IPC. Modal-only advisory checks use
`list-tabs --json` plus `list-panes --state --tab`, avoiding Zellij 0.44.1's costly
per-pane process scans. This unescaped table is bounded, anchored to structured
tab metadata and never used to authorize arming/actions or verify success.
Unsupported/ambiguous projections fall back to full JSON.

Arming retains full JSON focus checks. Mutation preflights retain the actual
claimed pane's cwd and identity checks; close/create receipts include unselectable
panes through full JSON. Zellij 0.44.1 has
no per-pane cwd CLI; checking `/proc/<agent-pid>/cwd` instead would not establish
the claimed pane's identity. Full action latency therefore remains distinct from
UI responsiveness and cheap background-check latency.

## Office Leads pane (opt-in)

Add `--roster /absolute/path/to/leads.json` to the existing tiled
`pi-agents-pane --scope <lead>` command in your Zellij layout. The scoped Hub and
Office Leads stack inside the same terminal, using the same rows and colors.
Without the flag, the scoped Hub is unchanged. Use an owned `0600` file in an
owned `0700` directory, for example:

```json
{"version":1,"leads":["desk","review"]}
```

The roster contains canonical, case-sensitive Hub `declared_name` labels for
native global roots, not display aliases or tab names. The office section updates
on the normal Hub refresh. Drag the horizontal divider with the left mouse button,
or press `[` to move it up and `]` to move it down. The split keeps room for both
headings and a row per list; when the pane is too short for both, only Hub is shown.
Press Tab to move selection between the sections, or click an Office Leads row to
select it. Use ↑/↓ or `j`/`k` to move and `q` to quit. The Hub section retains its
normal controls. With Office Leads selected, Enter checks
the live registry and the current Zellij pane inventory before switching to the
target's tab by stable ID. Stale, missing, ambiguous and other-session targets
cannot jump. Jump requires Zellij 0.44.1 and one attached client focused on the
Hub terminal. These checks are separate snapshots, not an atomic guarantee if
clients or panes change during the jump. It switches tabs only; it neither
focuses the target pane nor provides inbox, worker or lifecycle controls.

For a sidebar-only replacement, rehearse in a disposable session with similar
geometry. With one attached client focused on the old sidebar, the tested
Zellij 0.44.1 path uses `new-pane --tab-id <id> --direction right` to start the
new tiled sidebar alongside it. Without an explicit direction, a disposable
trial produced one-row panes even though Zellij returned a new pane ID. Verify
both sections render, the new sidebar is focused in the intended tab, and all
original panes are still present before using `close-pane --pane-id terminal_<old-id>`.
Then recheck visibility, focus, and the remaining pane IDs. The rehearsal does
not cover replacing an MCP-enabled sidebar; two instances cannot share its port.

Disposable acceptance: `python3 agent-hub-pane/test-office-leads-zellij.py`
verifies Enter focusing the local agent without a roster, sidebar replacement,
keyboard and client-PTY drag resizing in both directions, narrow/short layouts,
roster permission refusals, and two-client jump refusal followed by a verified
jump after one client disconnects.

## Tab-scoped MCP (opt-in)

Agents can use `/skill:create-agent` for the [standing-agent add/remove workflow](../skills/create-agent/SKILL.md).
Removal still requires the human sidebar confirmation described below.

`--mcp-config /absolute/private/sidebar.json` exposes this running sidebar's
operations at `http://127.0.0.1:<port>/mcp`. It requires an interactive Zellij
sidebar. Without the flag, no server, credentials, or extra startup queries are
created.

The config must be an owned `0600` regular, single-link file in an owned `0700`
directory, without symlinked paths. It is read once; restart to change it. Fields
are strict:

```json
{
  "port": 49152,
  "bearerToken": "<64 lowercase hexadecimal characters>",
  "maxPanes": 8
}
```

Generate the token with `crypto.randomBytes(32).toString("hex")` and write it
directly to the private config, not to logs, arguments, or committed files.
`maxPanes` must be 2–32 and counts **all terminal panes in the tab**, including
this sidebar and unregistered shells. The configured limit applies to keyboard
and MCP creation alike; ordinary keyboard-only sidebars retain their 32-pane limit.

Configure the intended Pi sessions in `.pi/mcp.json` or `~/.pi/agent/mcp.json`
with a per-tab entry (example only; no live configuration is installed automatically):

```json
{
  "mcpServers": {
    "hub-sidebar": {
      "url": "http://127.0.0.1:49152/mcp",
      "headers": { "Authorization": "Bearer ${HUB_SIDEBAR_TOKEN}" },
      "exposure": "direct"
    }
  }
}
```

The trusted launcher must supply `HUB_SIDEBAR_TOKEN` matching the private config.
Use a distinct port/token for each tab; do not share a global tab-control token.
The token is an explicit **capability for that sidebar's fixed tab**, not proof
of the calling agent's PID or identity. Any holder can exercise it. Private files
are not an OS security boundary against other same-UID processes. Do not give
this capability to untrusted agents. The named `HUB_SIDEBAR_TOKEN` is removed by
both sidebar New paths and the shared RPC child-environment scrub; ordinary
child launches do not automatically delegate it. New also removes the ambient
owned-RPC parent-channel flag; a standing agent has no parent reply pipe. Explicit trusted gate commands
retain their existing environment opt-out. Custom credential variable names may
still be inherited from the Zellij server; do not expose secrets there. Only loopback POST requests with the bearer token are accepted; browser
origins and unexpected hosts are rejected. No remote listeners or human-relay
credentials are enabled.

| MCP tool | Sidebar operation |
| --- | --- |
| `hub_list_agents` | Up to 32 verified standing agents in the pinned tab, stable IDs, public model/session ID, current lead, and `instance_id`; no cwd/session paths or transcripts. |
| `hub_create_agent` | Autonomous **New**, sharing keyboard validation, credential scrub and optional profile/model/prompt/fork bootstrap. |
| `hub_close_agent` | Select the verified target and request human **c then y**; the tool never closes a pane autonomously. |
| `hub_set_lead` | The same panel-local **Lead** designation; no registry, namespace, ownership, or permission changes. |

Create takes `name` plus optional [bootstrap fields](#optional-bootstrap-node-sidebar); close/lead take `agent_id` from the list. All three also
require `instance_id` from a fresh list and a unique `request_id` (1–128 letters,
digits, dots, underscores, or hyphens). Repeating identical input with the same
request ID returns its original result; changed input is refused. The bounded
256-request cache never evicts IDs during one sidebar lifetime. A restart changes
`instance_id`, so old requests cannot silently replay. There is no automatic retry.

Keyboard and MCP share one in-flight operation slot. Human modal input takes
priority; busy requests are refused, not queued. Delegated creation does not
require keyboard focus, but is pinned to the sidebar's verified startup tab:
moving the sidebar disables MCP actions rather than retargeting them. Keyboard
controls retain their focus and separate-confirmation checks. Existing Pi tool
permission gates still apply. Keyboard cancellation can stop preflight; MCP
cancellation is best-effort and disconnecting is not rollback. After dispatch,
cancellation cannot undo creation, and receipt verification continues. Unknown mutation outcomes inhibit **both** keyboard and MCP mutations.
Inspect actual panes before explicitly recovering/restarting the sidebar.

A `pane_created` response verifies the floating pane, **not** successful Hub
registration or task execution. Its `registration` is `not_yet_verified`; list
again to observe live registration. Created agents are independent interactive
sessions, not parent-owned RPC children, and survive their requesting agent's
exit. Enable Agent Hub in them for registration/messaging. Neither the requester
nor this MCP endpoint supplies arbitrary argv, cwd, or tab IDs. Model overrides
are exact explicit bootstrap options, not model-default changes. A fixed child-side
input/startup guard refuses CLI model substitutions before initial work can run. List again to
observe the registered model/session; pane creation alone is not task delivery.
Stopping the sidebar also stops its MCP listener, not the created agents. Use one
sidebar owner per tab; this is not a fleet supervisor or a cross-process transaction
against manual Zellij actions.

## Managed Antigravity panes

Build Fleet MCP (`npm run build:fleet-mcp`). The launcher uses the installed
`~/.local/bin/agy` with no arguments and a minimal environment. It does not
change sign-in, model defaults, workspace trust or global MCP configuration.

### Provision the mailbox UUIDs

Open Pi with Agent Hub enabled in the exact managed workspace. This can be a
short-lived Pi session; a native Pi lead does not need to exist. Use the same
workspace and mailbox root as the intended launcher and peers. For example, for
lead `project-lead` and sidekick `project-lead/reviewer`, enter these in Pi:

```text
/agent-external-register project-lead-mailbox
/agents external register project-reviewer-mailbox
/agent-external-list
```

Use distinct ordinary mailbox labels, **not** the reserved canonical lead name.
The registrar continues to refuse reserved labels. Copy the exact `ext-…` UUID
from each registration (or list) receipt. Put the lead UUID in its descriptor
as `externalId` (CoAS `EXTERNAL_ID`), and the sidekick UUID in its own descriptor
(CoAS `SIDEKICK_EXTERNAL_ID`). The operator descriptor, not the mailbox label,
establishes the lead or qualified sidekick route. If an ordinary label already
exists, inspect the list and verify it is the intended mailbox; do not infer an
ID from a name or edit the manifest or Fleet state by hand.

### Declare and launch the pane

The descriptor is supplied by the operator, not looked up in the workspace.
Use a regular, single-link `0600` file in an operator-owned `0700` directory
with no symlinked components. Version 1 accepts exactly:

```json
{
  "version": 1,
  "workspaceRoot": "/absolute/project",
  "scope": "example",
  "role": "lead",
  "name": "example",
  "externalId": "ext-9add32ee-0fb2-4c08-8f64-62d707fb7e42"
}
```

Use the real workspace path. A lead's `name` equals `scope`; a `sidekick` uses a
distinct lowercase name. `externalId` is the exact UUID returned by Fleet
registration, not a display-name lookup. `--check-config /absolute/descriptor.json`
validates only the file and schema.

For an operator-owned lead or sidekick, run the following as the Zellij pane's
command (not from a shell inside an existing pane). Give the pane the exact
`name` and working directory from the descriptor:

```sh
/absolute/repo/scripts/agy-fleet-pane --config /absolute/descriptor.json
```

The launcher checks the named pane and the existing canonical Maildir before
starting `agy`. The mailbox root defaults to `~/.pi/persist/external-agents`;
use the same operator-provided `PI_PANOPTICON_EXTERNAL_MAILBOX_ROOT` as the Pi
peers when overriding it. `running.json` beside the descriptor records the
wrapper and child PID generations, executable, workspace and pane identity.
The launcher holds a private lock. After an abrupt crash, inspect the recorded
process generations and recover the lock explicitly; never reclaim on age.

For keyboard New in the **Node Zellij sidebar**, provision the sidekick's
mailbox and descriptor first, and set `PI_PANOPTICON_EXTERNAL_DESCRIPTOR_FILES`
to a JSON list of those private paths in the sidebar's environment. Use `n`,
enter the descriptor's name, press `e`, enter `{"runtime":"agy"}`, then confirm
separately. No descriptor path or launch arguments are accepted from New.
Focus/Close recheck the process generations, terminal command, cwd and same-tab
pane; Close still requires separate human confirmation. Close removes the
presence receipt, not the mailbox, conversation or descriptor. The optional
Rust/WASI sidebar does not implement this runtime.

To enable explicit messaging, provision the [workspace Antigravity plugin](../fleet-mcp/README.md#antigravity-skill)
and have the operator approve that workspace in `agy`. Pane/process receipts
are not MCP delivery receipts.

## Testing

Fixture snapshot (offline, no live registry access):

```sh
./agent-hub-pane/pi-agents-pane --scope demo --registry "$PWD/tests/fixtures/agent-hub-pane" --once --json
```

Detached Zellij 0.44.1 acceptance test (creates and cleans up its own scratch session):

```sh
node agent-hub-pane/test-agent-pane-zellij.mjs
node agent-hub-pane/test-agent-pane-zellij.mjs --mcp
node agent-hub-pane/test-agent-pane-zellij.mjs --agy  # requires a freshly built Fleet MCP
```

`--agy` provisions lead and sidekick UUIDs through the documented Pi commands,
including refusal of a reserved lead label. With a fixture executable in a
private HOME it then verifies named New, focus, human-confirmed Close, process
cleanup, a stdio Fleet request/reply/ack from the launched process tree, and
retained mailbox history. It does not use a signed-in Antigravity session.

`--mcp` additionally runs a real MCP client against the sidebar in the disposable
Zellij session: authentication, same-tab New and live registration, retries,
foreign-tab refusal, shared Lead/Close controls, capability stripping, and agent
survival after client/sidebar exit. It uses a private temporary token and a fake
`pi` executable; no models, existing sessions, or live settings are touched.

Bounded attached load test: eight Hub panes across eight disposable tabs, four
synthetic output producers (400 lines/s configured, 45-second lifetime), no model
calls. Verifies all panes become interactive, output advances, idle polls launch
no Zellij queries, and input-driven focus/close/create have real pane receipts.
Reports focus latency including receipt polling; this is not a live-user benchmark.

```sh
node agent-hub-pane/test-agent-pane-zellij.mjs --load          # Python stdlib PTY
node agent-hub-pane/test-agent-pane-zellij.mjs --termwright   # native Termwright PTY required
```

Both paths clean up only their generated session. The Termwright path fails
explicitly if its platform-native addon is unavailable; it does not silently
substitute another driver.

The combined Termwright scale test runs **all groups concurrently in one session**:
one Hub with 10 standing fixture agents and ten Hubs with 1–5 each (40 agents,
51 terminal panes total). All groups share one fixture registry. It verifies
scope isolation, full-size rows, keyboard focus in every group, narrow two-line
paging and mouse focus in the dense group, cancellation, and process cleanup.
Display latency is observed through the attached terminal before querying the
focus receipt, avoiding measurement-induced metadata contention. It also holds a
confirmation open across a refresh tick, verifies modal checks avoid full scans,
and times the advisory metadata path separately from arming and action latency.

```sh
node agent-hub-pane/test-agent-pane-scale.mjs
```

Fixtures are lightweight Python processes, not model workers. Registry polling
uses the normal 2-second interval; only the fixture startup redraw delay is
zeroed. The run has a 150-second deadline and never touches existing sessions.

Termwright 0.7.7 officially supports Node 22/24. On this Node 25 ARM64 host its
optional native addon was omitted by `npm ci`; the matching addon can be installed
locally without changing the lockfile or defaults:

```sh
npm install --no-save --ignore-scripts --no-audit --no-fund @termwright/pty-linux-arm64@0.7.7
```
