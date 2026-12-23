# Changelog

Notable changes as SPR (Sparse Priming Representation) lines: dense, complete
facts for an LLM audience. Exact identifiers (versions, dates, commands, tools,
env keys, ADR numbers) are preserved; full prose rationale lives in Git history
(`git log --all -S <topic>`). [Keep a Changelog](https://keepachangelog.com/en/1.1.0/)
structure and [Semantic Versioning](https://semver.org/spec/v2.0.0.html) apply.

## [Unreleased]

### Added

- Advisory lock errors now show the acquiring Agent Hub name when available, time held and local PID visibility. Lock release and manual recovery rules are unchanged.
- Opt-in `pi-voice` desktop speech, reviewed `/voice thread` input to the current Pi conversation, and an optional isolated Matrix audio bearer. Trusted launchers can select STT and TTS independently, defaulting to local engines. Matrix text and attachments remain independent.
- Optional owner-installed `/speak-next` for one settled interactive reply over a pinned RDP output. No microphone or dictation changes.
- User-initiated desktop SSH stdio audio, `/voice finish`, optional local Vosk compatibility and a separate tool-free duplex lab with pause, resume, flush and timing checks.

- Project Web: literal Markdown body search, bounded note and block embeds in activation, and separate opt-ins for startup recall, reviewed capture and revision-checked management of notes attributed to the same qualified Agent Hub name. Existing write opt-ins remain create-only.

### Fixed

- Automations checks delivery scope before reserving a minute, includes the startup minute, ignores pre-creation matches and isolates invalid cron expressions. Schedule writes are serialized. Approved sends count toward the cumulative budget; removing a task clears its decision history. Old terminal receipts are compacted behind a per-task delivery marker.
- Fleet reads only enough valid envelopes for a page and validates acknowledgements by message ID. File-watch preserves unrelated pending events when a symlink changes target.
- Project Web now passes the search query to Foam before CLI flags, so results match note titles or aliases instead of listing unrelated notes.

### Changed

- Project Web supports vault subdirectories tracked directly by a parent Git checkout, without a nested `.git`; note commits exclude unrelated staged paths.
- Fleet MCP workspace routing no longer requires a Zellij pane. Registered native Agent Hub peers remain subject to the same workspace, namespace, visibility, and liveness checks.

## [2.0.0] - 2026-12-11

### Removed

- Removed `pi-abbs` and its `abbs_read`/`abbs_write` tools. For an old project registration, run `scripts/setup-pi-clean --project <dir> pi-abbs`. The external board, credentials, and notices are untouched.
- Retired the standalone direct-vs-Goal benchmark. The experiment remains reproducible from Git history; Goal's completion-hook and state tests remain in the product suite.
- Removed the optional HAR worktree harness. Use the repository checks directly; no slot teardown or deletion of local run data is required.
- **Breaking:** Removed `pi-team-workflows` (`/teams`, `team_*`, live teams benchmark).
  Remove old registrations with `make setup-package-clean PACKAGE=<package>`
  or, for project settings, `scripts/setup-pi-clean --project <dir> <package>`.
  Use `pi-team-workflows` or the legacy name `pi-teams` to match your registration.
  Update prompts and schedules that call the retired tools. [Subagents](extensions/pi-subagents/README.md)
  can handle one-off reviews but are not a drop-in replacement. Cleanup leaves saved data and session history intact.
- Removed `make clean-mailboxes` and its shell script. Agent Hub already reaps stale registrations and orphaned mailboxes; do not replace it with a manual directory sweep.
- Removed the `fire-review` skill and `/catch-up-and-refactor` prompt. Use `/catch-up` and request `/refactor` separately when needed.
- Retired `pi-overview` and its `/overview` command. Remove an existing local standalone registration with `make setup-package-clean PACKAGE=pi-overview`.
- `abbs-fleet` skill removed (CoAS-private operations guidance, unfit for the published package); `worktree-isolation` de-internalised.
- Automations daemon, systemd unit, Agent Hub daemon client, published daemon protocol + tests/build config removed; Agent Hub = file-backed registry + Maildir only, Automations = Pi-hosted scheduler only, no daemon mode/flag/compat layer.
- Style-only architecture fitness tests removed (`clean-code.ts`, `ux-tools-policy.ts`, doc-count/archive/SPR-format checks in `docs-hygiene.ts`); relative-link validation retained.

### Added

- [Office Leads pane](agent-hub-pane/README.md#office-leads-pane-opt-in): optional roster section inside the scoped Hub sidebar, using the same renderer and verified same-session Zellij tab jumps.
- [`pi-agentmail`](extensions/pi-agentmail/README.md): project-scoped email channel for a provisioned Pi root; count-only Agent Hub notices, filtered plain-text mail and confirmed mark-as-read through `message_read`, and opt-in new email or threaded replies through `message_send` to one configured address. Provider acceptance does not prove delivery. `AGENTMAIL_API_KEY` is injected through the environment and scrubbed from ordinary worker launches.
- Subagents: configured classification/model/thinking routes, settings → environment → default-three live/pending worker cap, named specialist Markdown profiles, exact owned-session resume, and explicit native session fork/clone primitive (shared history/cwd, not isolation). Private extension authority metadata is neutralized; inherited model/provider changes require explicit consent. Parent ask/notify uses bounded native RPC input/response and receipt notifications, not a model-prompt fallback; on-demand native history/cost summaries and settled notices add no coordination loop. Node sidebar keyboard/MCP New shares optional specialist/model/initial-prompt/fork bootstrap and retains human-only Close. No live settings/default migration or fork-on-decision orchestration. See [Subagents](extensions/pi-subagents/README.md) and [sidebar bootstrap](agent-hub-pane/README.md#optional-bootstrap-node-sidebar).
- `create-agent` skill (`/skill:create-agent`) guides agents through sidebar MCP creation and human-confirmed removal of independent standing panes, with registration verification and uncertainty/retry safeguards.
- Node Hub sidebar opt-in `--mcp-config <private-json>` adds loopback bearer tools `hub_list_agents`, `hub_create_agent`, `hub_close_agent`, and `hub_set_lead`. Keyboard/MCP share tab-bound validation, pane quotas, cancellation, and uncertainty inhibition; mutations use bounded instance-scoped deduplication. New creates independent default-model panes (not proof of Hub registration); Close requires human `c` then `y`; Lead stays panel-local. Provisioning is explicit, with no live settings changes or same-UID isolation. `HUB_SIDEBAR_TOKEN` is scrubbed from Node/Rust New and shared RPC child environments; trusted gate opt-outs remain. See [usage and limits](agent-hub-pane/README.md#tab-scoped-mcp-opt-in).
- `/catch-up` provides a read-only branch summary: intent, changes, unfinished work, and next steps.
- Agent Hub publishes optional `zellij: { sessionName, paneId }` agent-location hints for external UIs, including an agent-list pane per tab. Headless/RPC children omit them; hints are advisory, not authority. See [Zellij integration](extensions/pi-agent-hub/README.md#zellij-integration) for the record format and consumer requirements.
- `fleet-mcp` bounded v1 Fleet MCP server (`fleet-mcp/index.ts`, `FLEET_MCP_CONFIG` JSON): tools `fleet_register_external`, `fleet_agents`, `fleet_send`, `fleet_inbox`, `fleet_ack`, `fleet_unregister_external`, `fleet_status` over Agent Hub external registrar + Maildir; stdio default, loopback-only bearer HTTP (>=16 chars), absolute-root/bounded-limit/single-principal validation, atomic idempotent receipts (`0600`/`0700`), redacted errors; deployment/Tailscale/multi-principal out of scope.
- `spawn_agent` accepts an optional `capsule` — a compressed session handoff rendered into the child system prompt as an explicitly-labelled, secret-redacted, 4,000-char-bounded background block; `brief.context` stays the task-scoped field.
- Maildir envelopes carry optional descriptive metadata: `type` (`message` | `request` | `reply` | `notification`, default `message`), `inReplyTo`, `correlationId`; set via `agent_send` or Fleet `fleet_send` (`in_reply_to`, `correlation_id`), surfaced to receivers by `message_read` as `[request; reply-to=…; correlation=…]` and by `fleet_inbox` as `type`/`in_reply_to`/`correlation_id`. `from` stays harness-populated (`senderId` is canonical but unauthenticated provenance); legacy envelopes read as ordinary messages; stored metadata is normalized on read (trimmed, vocabulary-checked for `type`, unknown/forged values dropped, and bounded to 256 characters on both write and read so a mailbox writer cannot store a multi-KB `inReplyTo`/`correlationId`), types are never inferred from prose, and metadata triggers no execution, permissions, scheduling, or workflow state; Fleet idempotency fingerprints keep the raw caller correlation when it carries content (so padded pre-upgrade receipts replay) while the stored payload stays trimmed and blank still equals absent; replay also accepts the previous release's empty-string correlation slot (`""`) as equivalent to `null`, without weakening any other fingerprint mismatch; `message_read` renders `id=<filename>` first in the tag block so `inReplyTo` is reachable, and rendering comes from the receiving session's loaded code (pre-upgrade sessions omit unknown tags until restarted).

### Fixed

- Subagent completion tracking is per child incarnation, never a reused name/PID; startup/stop races revalidate ownership after awaits, only OS close proves exit, and failed protocols retain occupied slots. Temporary system prompts are fully written privately before launch; Matrix/bot/sidebar/ambient parent capabilities are scrubbed from non-owning child paths.
- `/boost <prompt>` now renews the lease timer and yield budget even before expiry or after exhaustion; explicit `plan`/`challenge` prompts do likewise. Context-only modes retain their budget cap, failed dispatch restores the previous lease, and in-flight/restore-failure blocks remain enforced.
- Agent Hub native pane controls reject confirmations before preparation finishes or after the confirmation receipt expires; early input is not queued, and origin/replay checks remain enforced.
- Agent Hub duplicate roots no longer publish or reserve a collided declared lead label; resumed aliases retain a claim only when the declared label is available.
- Matrix module-global SDK logging is silenced so queue/event housekeeping (e.g. "Stopping queue 'message' as it is now empty") no longer reaches the console or pi's TUI; warn/error still route to the extension notify path.

### Changed

- The supported Pi baseline is now 1.7.0. Development dependencies use `^1.7.0` so later 1.x releases are eligible; the lockfile records the tested resolution.
- Boost refuses to overwrite malformed settings and reports save failures. Boost settings and the Ollama sync tool honor `PI_CODING_AGENT_DIR`.
- Ollama discovery uses Pi’s provider refresh instead of writing `models.json` at session startup. Use `pi_ollama_sync_models` only for an explicit export.
- Agent Hub uses a bounded session tail for health and distinguishes provider failures from failed tools. Replies arrive through `message_read`; `agent_peek` is for diagnostics.
- The Automations schedule browser is read-only; Enter dry-runs, and removal requires the explicit tool. Read-only diagnostics can load through native `tool_search`; tools remain direct without it, and slash commands are unchanged.
- The messaging soak test now exercises 100 real Maildir writes and acknowledgements in an isolated directory instead of reporting simulated delivery and latency. Package import checks now reject unmatched entrypoint patterns.
- Shortened the remaining prompt templates: give the model the intent, hard constraints, and required checks without prescribing every step (Freehand).
- Local RPC workers move from Agent Hub into independently loadable [`pi-subagents`](extensions/pi-subagents/README.md); `spawn_agent`, `rpc_send`, `list_spawned`, and `kill_agent` schemas are unchanged. Enable both extensions for the previous combined surface; live settings are not migrated. Optional private, bounded identity reads and a shutdown barrier preserve namespaces and child-before-transport teardown.
- Make targets mirror `package.json` and CI: `ci`, `build`, `semgrep-scan`, `audit`, `test-coverage`, `check-package-imports`. `make setup`/`make setup-clean` accept `PROJECT=<dir>` to read and write `<dir>/.pi/settings.json` (default global `~/.pi/agent/settings.json`; a missing directory fails instead of creating one). `pi-boost` is user-installable, pinned by tests that require every `extensions/*/package.json` to be classified and the make help to advertise the helper's list.
- `prompts/README.md` removed: Pi loads every `.md` under `prompts/` as a command, so it shipped as `/README`. `/commit-and-push` reviews staged and unstaged changes, commits only the requested scope, and asks when the scope or destination is unclear. Root README simplified and notes that Zellij and Fleet config are not in this repository.
- Kanban reads fail loud on an event line whose `v` exceeds this build's version (`KanbanEventVersionError`) instead of silently dropping it; malformed lines at a known version are counted and surfaced as `skippedEvents` in `kanban_export_json`. `kanban_create` accepts optional `discovered_from: T-NNN` (validated parent), recorded as create-event provenance and exported as `discoveredFrom`.
- Kanban's authoritative log is now typed JSONL: `board.events.jsonl` holds one versioned (`v: 1`), schema-validated event per line (`create | move | claim | unclaim | expire | complete | block | unblock | note | delete | edit`). The space-delimited text `board.log` reader and its quote/checks escaping are removed; migrate an existing board once with `node scripts/migrate-kanban-log.mjs <kanbanDir>` (archives the old log).
- CI tests on the latest Node only; Node 22/24/25 compatibility matrix removed.
- Deliberate stops (`kill_agent`, session shutdown) mark an expected exit, so they no longer raise the missing-DONE follow-up; unexpected exits still notify.
- Distribution Git-only: npm publishing, tag-triggered `release` matrix, vendor-at-pack staging and `dist-npm/` removed; per-extension `package.json` keeps path/`git:` install; release = verified tag.
- Decision log = one SPR line per decision, absorbing the removed `docs/specs/`; `tests/architecture/docs-hygiene.ts` validates relative links in tracked Markdown (fenced code excluded).
- Goal completion runs the workspace-local `.pi/goal/settings.json` hook (evidence prose cannot complete); one bounded run/request, missing/invalid/failed/timeout leaves the goal open, genuine blockers pause via `goal_block`, liveness warnings never interrupt work.
- `pi-coas` → `pi-automations` hard cutover: tools `coas_*`→`automations_*`, commands `/coas`→`/automations(-status|-doctor|-workspaces|-schedules)`, env `COAS_*`→`AUTOMATIONS_*`, settings `coasProfile`→`automationsProfile`, state `.pi/coas`→`.pi/automations` (default `<cwd>/.pi/automations`, `AGENT_HOME` fallback removed); explicit-cwd needs an existing runtime (ADR-062).
- Goal keeps original file sources and writes only `goal.json` + one active `GOAL.md`; generated TODO/SPEC/PLAN/STATUS scaffolding and plan/approve no-ops removed; sources/history/safety controls intact.
- Kanban views read-only; JSON export kept, Markdown/snapshot export + snapshot-only modules removed; `kanban_compact` is the sole compaction trigger, explicit compaction keeps unique backups.
- Automations schedules session/workspace-scoped and model-agnostic: no model snapshot at creation, scheduler unsubscribed from `model_select`, model changes never skip due runs; legacy `MODEL_SNAPSHOT`/`skipped-drift` readable but inert.
- `pi-panopticon`→`pi-agent-hub` (directory/package rename only; tools, commands, settings and persisted identifiers unchanged, ADR-064).
- Host dependency/toolchain aligned to Pi 1.0.1: Pi/TUI dev deps + peers `^1.0.1`, schema imports use host `typebox`, `engines.node` `>=22.19`.
- Boost restores the baseline model on Pi's `agent_settled` boundary (not polling after `agent_end`); Goal, Subagents RPC waits and Automations finalize on the same boundary.
- `fleet-mcp` refactored into config/state-store/gateway-policy/Maildir-backend/MCP-transport/runtime-lifecycle layers: uniform-ESM build/run, fixed-principal schemas (no caller `client_key`), serialized mutations, durable ack/unregister tombstones, strict HTTP, accurate readiness, graceful shutdown, documented deployment boundaries.
- `/goal <text>` and `/goal file <path>` run immediately to evidence-based completion; planning/milestone-verification/approval tools + plan/approve no-ops removed; plain run/resume = unbounded persisted sentinel, `--turns N` = explicit 1–20 turns; ownership/stop/pause/session-replacement/liveness-containment/local completion hook enforced.
- pi-boost ships no hard-coded provider/model defaults: unconfigured settings plan from host-registry text-capable models (`ctx.modelRegistry.getAvailable()`), warned auto fallback, fail-closed when none usable, stale explicit selections never substituted; `/boost` gains a registry-backed multi-select (cap 4, empty = auto); single mode = one model, no judge; fusion explicit (ADR-056).

## [1.2.0] - 2026-09-01

### Added

- Matrix: `matrix-js-sdk@41.9.0` replaces deprecated `matrix-bot-sdk@0.8.0`.
- `MatrixClientAdapter` boundary: bridge depends only on a narrow adapter interface.
- `FileSyncStateStore`: atomic, permission-restricted, symlink-rejected Matrix sync-token persistence with corrupt-state quarantine.
- Bounded Matrix ingress policy (`maxBuffer`, `globalBurstLimit`, `perSenderBurstLimit`, `rateWindowMs`, `overflowPolicy`) with redacted diagnostics.
- `engines.node: ">=22"` in the root package and every extension manifest.
- `coverage/` git-ignored.
- Structured tool-failure metadata `FailureDetails` (`code`, `retryable`, `action`, `schemaVersion`, `truncated`, `correlationId`).
- Deterministic behavioral evaluation harness under `tests/evals/` (tool-selection + team-routing fixtures).
- CI: namespace/type/lint/knip/coverage checks, Node 22/24/25 compatibility, production audit, gitleaks secret scan, per-package install smoke tests.
- `lib/daemon-protocol/` published surface (ADR-053): paths, `AdmissionScope` capability proof, registry types, wire codec, `RegistryEventBuffer`; `pi-panopticon` + per-extension installs resolve without the private systemd daemon.
- ADR index (`docs/adr/README.md`): 024/033 numbering collisions, 020/028 gaps, next sequential slot.
- Architecture guard test: zero `daemon/src` imports inside `lib/daemon-protocol/`.

### Security

- Removed the `matrix-bot-sdk -> request -> request-promise` chain; production `npm audit --omit=dev --audit-level=high` = zero findings.
- Matrix diagnostics redact access/bearer tokens + terminal escape sequences.

### Changed

- `fail()` in `lib/tool-result.ts` accepts `FailureDetails`, backward-compatible with arbitrary `Record<string, unknown>` details.
- `fitness.yml` runs only architecture-fitness suites (no duplicate check+test); `actions/checkout` SHA-pinned in both workflows; `install-smoke` matrix = all 11 extension packages + root.
- Biome lint scope extends to `scripts/`; knip entry extends to `scripts/*.mjs` (closes the orphan-script blind spot).
- `README.md` prerequisites clarified (Python 3 only for `security:semgrep`); `package.json` `description`/`author` filled.
- `extensions/pi-panopticon/README.md` drops provisional MEMORY.md surface references.

### Removed

- Retired `pi-bionic`, `pi-doctor`, `pi-event-loop` (extensions/manifests/tests/fixtures/examples/operator docs); retained CoAS scheduler exposed as `pi-scheduler`.
- Removed the superseded hierarchical Teams/swarm runtime + compatibility commands/tools/manifests/tests; retained `pi-teams` = consult/debate/research only.
- Removed test-only production modules per ADR-054 (+ tests/fixtures): `pi-teams/worktree-isolation.ts`, `pi-panopticon/ui/memory-renderer.ts`, `pi-panopticon/ui/memory-writer.ts`, `pi-kanban/lifecycle.ts`; pi-teams `node:child_process` boundary now zero; the no-exemptions test-only-import rule lands with the remaining dispositions (tracked separately).
- Removed unreferenced scripts `scripts/session-spool-hook.mjs` (ADR-017 POC) and `scripts/t851-artifact-smoke.sh`.

## [1.1.0] - 2026-06-24

### Added

- Initial release: SOTA readiness tracking report + architecture fitness gates.
