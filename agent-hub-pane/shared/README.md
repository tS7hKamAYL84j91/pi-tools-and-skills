# Shared Hub experiment

**Worktree prototype, not a replacement or live install.** The existing
[interactive Node pane](../README.md) remains unchanged.

One read-only Rust/WASI plugin holds one scope-indexed agent snapshot. A pinned
floating view follows the active **mapped** tab, retaining selection/scroll state
by stable tab ID. Switching tabs projects the existing cache; it does not read
the registry again. No sidecar daemon, agent dispatcher, or model calls.

## Boundaries

- Agent data is read-only and **reported**, not process-verified. This experiment
  does not focus, create, close, message or otherwise control agents.
- Default refresh remains 2 seconds. The only file reader is the plugin's scan
  callback, never rendering/tab-change callbacks. Records are indexed by scope
  once, so source reads scale with agents rather than agents × tabs.
- Explicit tab-name → canonical-scope mapping; unmapped tabs never broaden to all
  agents. Lead matching is exact; helper namespaces are Hub-normalized lowercase.
- Registry path is relative to Zellij's `/host` mount. Directory components and
  files are opened without following symlinks. File opens are nonblocking and
  require regular files, at most 64 KiB each, with a 4,096-entry scan cap. Dotfiles
  and ownership journals are skipped; session/mailbox subdirectories are never opened. Partial
  scans are labelled. No registry writes or exported snapshots.
- Native `ReadApplicationState` and `ChangeApplicationState` permissions remain
  operator-gated. The latter is a **broad Zellij capability**, not a narrow
  self-move capability; the code uses it only for its own plugin pane. It does not
  request `RunCommands`, network, other-plugin messaging, full-HD or configuration
  capabilities. No live permission cache is modified by the tests.
- Denial means zero registry reads and no follow behavior. Tests approve only the
  two expected permissions in a disposable session with private HOME/XDG/socket
  directories, never in a live session.

## Known prototype limitations

- **One explicitly configured owner client only.** `owner_client` is required;
  other WASM copies (including orphan CLI-client copies) never subscribe, scan or
  move. The owner also checks that it is still an interactive client before reads
  and moves. Multiple-client observation pauses reads/following; this is not shared
  data across client-specific views. Native client-change events are asynchronous.
- This is an **overlay**, not a reserved tiled sidebar; it can cover terminal text.
  No existing pane is resized to make room.
- Zellij 0.44.1 sends ordinary `TabUpdate` events only to active-tab plugins.
  Following therefore uses the global, approximately one-second `SessionUpdate`
  stream. A data-free frame precedes transfer, and filtered rows appear only after
  an atomic session snapshot verifies the plugin's destination. Expect roughly
  1–2 seconds, not instant tab following. No extra tab polling loop is added.
- Minimum-size and pane-count guards reject obviously unsafe targets. They are
  not an atomic placement guarantee: the host can drop an extracted pane if
  placement fails or changes concurrently. This remains a production limitation.
  Moves are single-flight with a five-second receipt watchdog independent of refresh cadence.
- Both native pane-transfer handlers mix stable IDs and positions. The prototype
  **refuses a target whose ID differs from its position**, rather than risk moving
  into the wrong tab after close/reorder. A host fix is needed for general use.
- Native extraction can auto-repack neighboring floats. Before transfer, the
  plugin restates **only its own** current floating coordinates. This marks that
  floating layout manually positioned/dirty, as arrival already does. Tests keep
  assertions on every agent rectangle and focus; no agent geometry is restored
  from stale snapshots and global `auto_layout` is not changed.
- Closing the plugin (or its containing tab) stops its cache. There is no daemon,
  election or automatic resurrection. Missing move receipts fail closed.
- The ASCII-safe rendering is deliberately minimal; existing Node controls and
  process-liveness checks are not retired.

## Build and checks

The SDK and its utility crate are pinned to Zellij 0.44.1. WASI capability-file
handling currently needs a pinned nightly; this does **not** change Rust's global
default toolchain. `cap-primitives`' public extension hooks provide no-follow /
nonblocking opens without `cap-fs-ext`'s unsupported WASI metadata adapter.

From this directory:

```sh
rustup toolchain install nightly-2026-02-12 --profile minimal --target wasm32-wasip1
CARGO_BUILD_JOBS=1 cargo +nightly-2026-02-12 build --locked --release --target wasm32-wasip1
CARGO_BUILD_JOBS=1 cargo test --locked --tests -- --test-threads=1
node test-zellij.mjs --deny
node test-zellij.mjs --cadence
node test-zellij.mjs
node test-zellij.mjs --scale
node test-zellij.mjs --multi-client
node test-zellij.mjs --reordered
```

Native tests exercise confinement, FIFO/symlink refusal, bounded reads, strict
scope matching, cached projections and independent view state. Termwright drives
real permission prompts and tab switches in disposable Zellij sessions. The
acceptance fixture changes registry data *after* the first scan, then proves the
same plugin shows cached filtered data across tabs without additional reads;
manual refresh updates the one shared index. Structured scan counters from every
WASM instance are checked, not just the visible instance's counters. The scale fixture uses 40 standing
fixture processes across 11 mapped tabs. A 60-second **fixture-only** interval
isolates tab-switch reads from periodic refresh. The separate `--cadence` run
omits that override and verifies the normal two-second refresh.

Plugin configuration fields (see the test harness's temporary KDL):

| Field | Meaning |
| --- | --- |
| `registry` | Relative directory under `/host`; default `agents` |
| `owner_client` | Required interactive Zellij client ID; no automatic election |
| `scopes` | Required JSON object mapping exact tab names to canonical scopes |
| `interval` | Seconds, 0.25–3600; default 2 |
| `diagnostics` | `true` shows scan/read counters; default off |

No install or live-layout modification command is provided: validate this branch
and review the native limitations/permissions before deciding on deployment.
