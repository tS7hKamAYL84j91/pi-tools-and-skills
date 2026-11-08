# Agent Hub Zellij Pane

Compact, interactive terminal side pane for Zellij tabs. Shows the tab's lead agent and its namespace helpers from Agent Hub (`~/.pi/agents`).

## Usage

```sh
./agent-hub-pane/pi-agents-pane --scope <canonical-lead> [--registry <dir>] [--interval <seconds>] [--once] [--json] [--no-color]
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

Exit codes: `0` success, `2` argument error, `3` registry unreadable.

## Advisory scope index

New Agent Hub writers maintain `.scope-index-v1/` alongside canonical records.
Its private `0700` directory contains empty `0600` markers: hashed record filename,
hashed scope, and a file-version tuple (device, inode, size, mtime, ctime). No
records, tasks, messages or transcripts are copied into the index, and namespace
labels never become filesystem paths.

Continuous **display** snapshots use matching hints to open only their scope's
JSON records. They still enumerate canonical filenames and check metadata for
all records: missing/stale/ambiguous hints, old writers, malformed state, unsafe
paths or observed directory changes fall back to the original full scan. Every
selected body is checked against its own ID, scope and post-read file stamp.
The pane never repairs/writes the index or changes file modes.

Canonical publication happens first, then a marker bound to that writer's temp
inode is published. Exit/reaping removes the canonical record first. Failed hint
publication never blocks a canonical update; existing heartbeat publication can
recover it. Already-private files/directories are no longer chmod'd on reads,
avoiding artificial ctime changes while retaining all permission repair/checks.
Mixed versions remain correct but may stay on the full-scan fallback.

The index is **not authority or a signature**. Action preflights, name checks,
post-await revalidation and one-shot/JSON snapshots keep the full canonical path.
Same-user index tampering is not an authentication boundary; it cannot inject a
foreign-scope body or authorize an action. Snapshots remain per-file observations,
not globally atomic transactions: an unselected in-place edit after its metadata
observation can appear on the next refresh, just as a concurrent full-scan edit can.

This reduces canonical JSON reads toward the sum of displayed scope sizes. It
**does not eliminate O(agents × tabs) metadata checks**. Warm-cache CPU benefits
depend on record size; fewer JSON reads are not an eleven-fold latency claim.
No daemon, election, new cadence or UI/layout change is introduced.

## Interactive Controls (Zellij)

Footer: `n:new c:close l:lead q:quit` (`n+ c- l:lead q:quit` below 27 columns; read-only fallback: `q:quit`).

- **Select row**: `j` / `k` or Up / Down arrows.
- **Focus agent**: `Enter` or left mouse click. Uniquely targets the agent's pane in this tab/session. Reveals/raises hidden floating panes; focusing a tiled pane hides floating panes while agents continue running.
- **Create agent**: `n`, enter a name, press `Enter` to preview, then `Enter` or `y` to confirm. Starts an interactive `pi --name <name>` floating pane in this tab and project directory using Pi's default configured model. Known Matrix credential environment variables are removed and Matrix is disabled. Custom credential variable names may still be inherited from the Zellij server; do not expose secrets there.
- **Close pane**: `c`, verify pane number in prompt, press `Enter` or `y` within 5 seconds to confirm (`n` cancels). Performs a Zellij pane close.
- **Designate lead**: `l` sets the selected agent as the panel-local lead until exit.
- **Quit**: `q` or `Ctrl-C` exits and restores terminal state.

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

## Testing

Fixture snapshot (offline, no live registry access):

```sh
./agent-hub-pane/pi-agents-pane --scope demo --registry "$PWD/tests/fixtures/agent-hub-pane" --once --json
```

Detached Zellij 0.44.1 acceptance test (creates and cleans up its own scratch session):

```sh
node agent-hub-pane/test-agent-pane-zellij.mjs
```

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
node agent-hub-pane/test-agent-pane-scale.mjs --indexed
node agent-hub-pane/test-agent-pane-scale.mjs --indexed --full-scan
node benchmarks/pane-index.mjs
```

`--indexed` uses the real scope-index publisher in standing Node fixture agents.
A quiescent 2.5-second window measures canonical reads and metadata checks in all
11 real panes, normalized by their snapshot counts. It then resumes writers and
checks renames, namespace moves, cross-tab action refusal, a real join/exit, legacy
in-place edits, and publisher recovery. Fixtures retain the production 5-second
heartbeat cadence; no models are called. `--full-scan` uses the same Node producers,
holding the index outside the fixture registry only during the frozen measurement
window, then restoring it before churn checks. The offline benchmark alternates warmed
full/indexed reads and reports timings without turning them into a flaky CI gate.

Fixtures are lightweight Python processes, not model workers. Registry polling
uses the normal 2-second interval; only the fixture startup redraw delay is
zeroed. The run has a 150-second deadline and never touches existing sessions.

Termwright 0.7.7 officially supports Node 22/24. On this Node 25 ARM64 host its
optional native addon was omitted by `npm ci`; the matching addon can be installed
locally without changing the lockfile or defaults:

```sh
npm install --no-save --ignore-scripts --no-audit --no-fund @termwright/pty-linux-arm64@0.7.7
```
