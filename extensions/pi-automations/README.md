# Pi Automations Extension

TypeScript-native Pi control surface for Automations workspaces, schedules, and
runtime health. See [Configuration](#configuration) for how the data root is selected.

This extension does **not** depend on a sibling `~/git/automations` checkout and does
not shell out to Automations scripts. Schedules are run by an in-process pi-hosted
scheduler while pi is open; no user crontab is read or modified.

`pi-automations` owns recurring operational scheduling and policy, including WIP pick
routines, morning briefs, state capture, and recurring reviews. Those schedules
may instruct use of `kanban_*` tools, but cron/cadence/policy ownership stays in
Automations rather than `pi-kanban`.

## Choose the next step

1. Check the runtime with `automations_status`, then use `automations_schedule_list`
   and `automations_schedule_preview` to inspect schedule state. Use `automations_doctor`
   for runtime diagnostics. For an enabled task, `automations_schedule_run({ taskId })`
   previews its prompt and paths; it does not queue work.
2. Change cadence or delivery only with operator authorization. When adding a draft,
   pass `disabled: true`: an enabled schedule is eligible as soon as the host reconciles
   it. Reserve `targetAgent` for operator-approved cross-agent delivery.
3. If a run is parked, find its request ID with `automations_approval_inbox_list`.
   `approvalRequired: true` or a sensitive-action prompt match parks the run before
   delivery. Only the provisioned principal session (`PI_PRINCIPAL=1`) may approve,
   reject, or defer. Approval is recorded before resume is attempted; if resume fails,
   inspect the request and scheduler state rather than resubmitting the prompt.
   A queued prompt is not proof of completion.

## Stable Tools/Commands

### Tools

When `tool_search` is active at session start (for example with Pi's
`--tools +tool_search`), search for status, doctor, workspace list, schedule list,
or schedule preview to load those tools on demand. They are direct when search
is unavailable or inactive. Pi's explicit `--tools` allowlist and
`--exclude-tools` still apply. Workspace context tools stay direct; mutations
and approval decisions keep their existing authorization. The approval inbox
list is not deferred because listing also runs retention cleanup.

| Tool | Purpose |
|---|---|
| `automations_status` | Summarize the local Automations data root |
| `automations_doctor` | Run TypeScript runtime diagnostics |
| `automations_workspace_list` | List `${AUTOMATIONS_HOME}/workspace` (or legacy `workspaces`) |
| `automations_workspace_read` | Read workspace `CONTEXT.md` by gradual disclosure; summary by default, guarded `section`/`full` modes |
| `automations_workspace_update` | Append stable non-secret facts to `CONTEXT.md`; archives/compacts oversized active context |
| `automations_workspace_create` | Create a workspace record without Matrix room creation |
| `automations_schedule_list` | List file-backed schedules; optional `cwd` targets another project's Automations runtime |
| `automations_schedule_preview` | Read-only preview of enabled schedules; optional `cwd` targets another project's runtime |
| `automations_schedule_add` | Add a file-backed schedule and reconcile the pi-scheduler when targeting the current runtime; optional `cwd` adds to another project |
| `automations_schedule_run` | Dry-run a schedule; optional `cwd` targets another project's runtime |
| `automations_schedule_remove` | Remove a schedule file pair and reconcile the pi-scheduler when targeting the current runtime; optional `cwd` removes from another project |
| `automations_governance_resolve` | Classify input against privacy keywords and advise on LLM model routing. Advisory only. |

### Commands

- `/automations-status`
- `/automations-doctor`
- `/automations-workspaces`
- `/automations-schedules` — browse schedules; Enter dry-runs the selected task.
  The browser is read-only. Use `--text` for text inspection or the explicit
  `automations_schedule_remove` tool for an authorized removal.
- `/pi-scheduler` — show and reconcile the in-process scheduler

These commands do not depend on `tool_search`.

## Provisional Surfaces

- Workspace fact extraction and summarization hooks.
- Schedule recurring rules syntax expansion.

## Cross-Extension Dependencies

- Schedules may invoke `kanban_*` tools (provided by `pi-kanban`).
- Uses `pi-agent-hub` for injecting schedule prompts.

## TUI Status

When Automations context exists, the status bar shows a compact operational field:

```text
automations: <workspace|on> <✓|idle|⚠> [sch enabled/active] [q<queued>] [f<failed>]
```

This is intentionally operational state only: workspace/scheduler health, enabled schedules, active runs, and ephemeral queue-level telemetry. The `q` and `f` suffixes appear only when non-zero. Counters reset when the scheduler stops (session close / pi exit).

## Scheduled-run settlement

Low-level `agent_end` attempts are retained until Pi emits `agent_settled`.
Retries and recovery do not record premature completion or interruption. Queued
scheduled runs retain separate markers and outcomes; shutdown discards pending
attempt buffers while the scheduler records active-run interruption as before.

## Schedule continuation (opt-in)

A schedule created with `continuation=true` (serialized as `CONTINUATION=1` in its `.env` file) persists a single bounded, non-secret summary of its most recent completed run under `${AUTOMATIONS_HOME}/schedule-runs/{taskId}.json`. On the next trigger, the scheduler claim-checks that the file exists, the run is complete, and the summary is not stale (≤7 days) before injecting a compacted prior-run block at the top of the scheduled prompt.

The run-state file contains no history array; each successful capture overwrites the prior state so the injected continuation block stays constant-size. The summary and next-action fields are capped, and interrupted runs are not injected as prior context. Run state is removed when the schedule is removed or continuation is disabled.

Continuation schedules remain subject to the ADR-0008 delivery guard: they are only injected when workspace/target-agent scoping matches.

## Session model independence

Schedules target a Pi session/workspace (or an explicitly authorized `TARGET_AGENT`), not a model. Creation does not snapshot `ctx.model`, the scheduler does not subscribe to `model_select`, and changing or restoring the active session model never skips or rewrites a due run. Legacy `MODEL_SNAPSHOT` entries in existing `.env` files are accepted and ignored; new and rewritten schedules do not emit them. Model-routing governance remains advisory and separate from schedule admission.

## Configuration

Resolution order:

1. Explicit `AUTOMATIONS_HOME`.
2. Project `.pi/settings.json` `automations.automationsHome`.
3. Nearest project-local `.pi/automations` containing `workspace/`.
4. User/global settings `automations.automationsHome`.
5. `<cwd>/.pi/automations` for the current runtime.

The workspace registry directory is `workspace/`. A tool's explicit `cwd` override
must point to an existing directory and resolve to a configured or discovered data
root inside that directory; it does not create a fallback runtime.

Optional `.pi/settings.json` override:

```json
{
  "automations": {
    "automationsHome": "~/.pi/automations"
  }
}
```

`AUTOMATIONS_HOME` wins over all discovery. Project-local discovery wins over user/global settings so EO repo-local Automations state is preferred by default.

## Governance Policy

Workload governance maps input classified as secret-adjacent/credential/pii/workspace-private to local-only advisory models, and routes public input by intent. It is driven by the `automationsProfile` top-level setting:

```json
{
  "automationsProfile": {
    "localOnlyTriggers": ["secret-adjacent", "credential", "private-key", "password", "pii", "workspace-private"],
    "modelRoutingPolicy": {
      "localPrivateFallback": "ollama/gemma4:26b",
      "localTriageOnly": "ollama/lfm2.5:latest",
      "gmReviewedSimpleCode": "ollama/gemma4:26b",
      "navigator": "ollama/gemma4:31b",
      "advisoryFallbackChain": ["ollama/gemma4:31b", "ollama/qwen3.6:latest"]
    },
    "escalationThresholds": {
      "noToolActivitySeconds": 120,
      "repeatedProviderFailures": 2,
      "repeatedCompactions": 2,
      "validationFailures": 2,
      "authorityWaitMinutes": 1440
    },
    "requiresLocalOnlyForPrivateInput": true
  }
}
```

The `automations_governance_resolve` tool classifies input against `localOnlyTriggers` and resolves an advisory model based on the intent-to-policy mapping:

| Intent | Public input source | Private input fallback |
|---|---|---|
| `triage` | `modelRoutingPolicy.localTriageOnly` | `advisoryFallbackChain[0]`, then `localPrivateFallback`, then escalate |
| `code` | `modelRoutingPolicy.gmReviewedSimpleCode` | same |
| `navigator` | `modelRoutingPolicy.navigator` | same |
| `review` | `modelRoutingPolicy.navigator` | same |
| `unknown` | none | `advisoryFallbackChain[0]`, then `localPrivateFallback`, then escalate |

The tool returns purely advisory metadata; it never alters the active session model. Escalation records are appended to the active Automations workspace `CONTEXT.md`, or to `${AUTOMATIONS_HOME}/governance/escalation.log` if no workspace is active, and never contain the input text.

## Workspace Context Policy

`CONTEXT.md` is active durable memory, not a transcript dump. Keep it small and SPR-style: stable, non-secret facts that are useful across turns/sessions.

`automations_workspace_read` is gradual-disclosure safe:

- Default mode is `summary`: returns path, byte size, sampled headings, and a bounded preview only.
- `mode=section` requires `section` heading text and is guarded for oversized files.
- `mode=full` is explicit and rejected for files above the hard full-read limit.

`automations_workspace_update` appends a stable fact, then compacts when active `CONTEXT.md` exceeds the threshold. Compaction copies the previous file into `archive/CONTEXT.<timestamp>.md` with private permissions and rewrites the active file to a small SPR memory plus archive index.

## What this does NOT do

- Does not install cron or modify host scheduler state.
- Does not run schedules while pi is closed.
- Does not own kanban board mechanics; scheduled prompts may use `kanban_*` tools but cadence/policy stays in Automations.
- Does not create Matrix rooms or mutate external services.
- The pi-scheduler's queue telemetry (queued/failed counts and last task timestamps) is ephemeral, not a long-term metrics store.
- Does not store secrets in workspace context.

## Safety

- No model-callable tool can install cron or modify host scheduler state.
- The pi-scheduler only runs while pi is open and injects due schedule prompts as pi user messages.
- Schedule admission is model-agnostic; active model changes do not skip, recreate, or mutate schedules.
- Automations schedules may use `kanban_*` tools for board work, but `pi-kanban` remains a schedule-free board surface.
- Workspace reads/writes are confined to `${AUTOMATIONS_HOME}/workspace` unless the target already has `.pi/automations/workspace.env` metadata.
- Workspace context reads default to bounded summaries; full/section reads have hard size guards.
- Workspace context updates use pi's file mutation queue, reject symlinked `CONTEXT.md` files, and archive before compacting oversized active context.
- Schedule files preserve the existing `.env` + `.prompt` storage format but are written from TypeScript with private permissions.
- Tool output is truncated before entering model context.
- Startup selects the most recent matching minute in the past 24 hours, including
  the current minute, but never before a recorded creation time. Invalid cron
  expressions are reported without blocking valid tasks. Storage errors still stop the scan.
- Creation, removal and dispatch share a per-task lock. Direct and approved sends
  count toward the same run budget, including approvals from Agent Hub. The last 100 decisions are retained separately
  from the cumulative count. Older histories initialize that count from retained
  queued entries; already discarded entries cannot be reconstructed. Removal clears both.
- A crash can leave a task lock behind. As with Fleet, locks are never stolen
  based on age or PID. On contention, `/automations-doctor` reports the lock
  path and, when available, the Agent Hub name at acquisition, PID, age in
  seconds and whether that PID was visible locally at the time of the error.
  Older locks, standalone processes and ambiguous agents show `unknown`.
  Names are diagnostic labels, not identity proof. PIDs can be reused or
  hidden by process isolation. Only
  after an operator has verified all writers are stopped may they clear that
  abandoned lock. Preserve the index, receipts and approval records; do not
  replay a possibly delivered prompt. Other tasks use independent locks.
- The first claim imports existing delivery receipts. At most once per UTC day
  per active task, delivered, rejected and failed-before-send slots older than
  24 hours are retired after saving the latest delivered minute. Pending approvals
  and uncertain sends are retained. Stop older schedulers before upgrading shared storage.
- The [ADR-0008 delivery guard](scheduler-delivery.ts) checks eligibility before
  reserving a minute and again at dispatch. It skips a workspace schedule in
  a task-scoped session or when the known workspace differs. With
  `TARGET_AGENT`, delivery instead requires an exact active agent-name match.

## Developer entry points

- [Delivery](scheduler-delivery.ts) and [slot admission](../../lib/automations-slot-state.ts):
  see the [scope tests](../../tests/automations/pi-automations-scheduler-delivery-guard.test.ts)
  and [slot admission tests](../../tests/automations/pi-automations-scheduler-slot-admission.test.ts).
- [Approval gate](scheduler-approval.ts) and [resume](scheduler-resume.ts):
  the [inbox tests](../../tests/automations/pi-automations-approval-inbox.test.ts)
  cover principal checks, resume failures, and uncertain delivery without replay.
