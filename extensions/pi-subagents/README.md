# Pi Subagents

Persistent, parent-owned local RPC workers. Agent Hub is optional and retains
peer messaging; Subagents owns child launch, RPC, shutdown and session references.

## Enable

`make setup-package PACKAGE=pi-subagents` enables this extension;
`make setup` enables Agent Hub, Subagents and Goal together. These are explicit
settings-changing commands, not automatic migration. A Hub-only installation
must also enable Subagents to retain worker tools. Repository changes do not
alter live settings or model defaults.

## Tools

Spawn with a bounded `brief` (or a short `task`), then use `rpc_send` or
`list_spawned` to inspect progress. Use `kill_agent` only for a worker you
own; use the Hub sidebar for standing agents.

| Tool | Purpose |
| --- | --- |
| `spawn_agent` | Start a worker with an optional task/brief, named profile, exact model/thinking override, capsule, explicit fork, or owned-session resume. |
| `rpc_send` | Prompt/control/query an owned child; wait for final settlement, read native entry cursors, or answer a pending parent request. |
| `list_spawned` | Inspect current children; `profiles: true` lists specialists; `history: true` summarizes owned native sessions without raw transcripts. |
| `kill_agent` | Stop one owned child and remove it only after process close is verified. History remains. |

Startup verifies the child's exact native session ID/path and selected model
through a correlated `get_state` response. A supplied task is sent immediately
and its acceptance is acknowledged. **Acceptance, queued, settlement and exit
zero are not verified task completion.** Inspect actual results.

Use `rpc_send` with `prompt` for an idle worker. Native `steer`/`follow_up` may
remain queued until a run starts. Waiting uses `agent_settled`, not intermediate
`agent_end`; timeout/abort/rejection/unavailable protocol return failures rather
than claiming completion. The `since` and `entryLimit` fields support
`get_entries`: pages include `nextCursor`, `hasMore`, and native `leafId`.
Unknown cursors fail; oversized pages fail without advancing the cursor.
RPC tool responses redact credential-shaped strings and transport headers.

## Configuration and routing

Pi's merged settings supply the extension-owned `subagents` block:

```json
{
  "subagents": {
    "maxWorkers": 3,
    "modelRoutes": {
      "sequential": { "model": "your-provider/your-model", "thinking": "high" }
    },
    "parentRequests": true,
    "notifyOnSettled": true
  }
}
```

The model above is a placeholder, not a shipped route. No provider/model is
hard-coded. Precedence: explicit model/thinking → selected specialist → configured
classification route → existing host default. An explicit model does not inherit
another route/profile's thinking level. The tool reports the actual thinking
level if the host clamps it. Unavailable exact models fail; no silent substitute.
Topology in a brief is advisory, not an automatic multi-agent dispatcher.

Cap precedence: `subagents.maxWorkers` → `PI_SUBAGENTS_MAX_WORKERS` → built-in
**3** (integer 1–32). Invalid explicit settings fail. The cap counts live owned
processes, including idle workers and startup admission; excess requests fail
immediately, never queue. Protocol failure does not prove process death or free
a slot. A factory's stricter per-session limit still applies.

## Named specialist profiles

User profiles live in `~/.pi/agent/agents/*.md` (respecting Pi's agent-directory
override). The nearest `.pi/agents` project scope applies only when the host
trusts the current project. Trusted project profiles override user names.

```markdown
---
name: reviewer
description: Read-only code review
tools: read, grep, find, ls
---
Review the supplied scope; report reproducible findings without editing files.
```

Optional `model` and `thinking` frontmatter follow the settings syntax. `tools`
may be a comma-separated string or YAML array; omission preserves host defaults.
Explicit empty/malformed lists, glob/overlay syntax, symlinks, oversized files,
unsafe scopes and duplicate names fail visibly; a malformed project override
never silently falls back to a broader user profile. Files are bounded to 64 KiB.
Select with `spawn_agent { name: "review", profile: "reviewer", task: "..." }`.
Caller overrides are explicit; this is not an OS sandbox or a permission grant.

## Fork/clone and resume

`fork: true` copies the parent's active native branch. Optional `forkEntryId`
selects an entry **through which** to copy (inclusive); it must be on the active
branch. The parent is not navigated or rewritten. Native prompt/tool history,
compaction checkpoints, labels and context edits are preserved. Private extension
state/metadata is neutralized so a child does not inherit approvals or ownership.
In-flight parent tool calls receive explicit synthetic *unobserved-result* errors,
not invented success receipts. Child instructions append to this context.

Full-history sharing is explicit, not the default. Forks pin the source model;
a different model/provider requires `allowContextModelChange: true` after privacy
review. **Lineage is not isolation:** the working tree/cwd is shared unless the
caller explicitly supplies another cwd. There is no implicit worktree/container.
Prompt-cache benefits depend on the provider/model; they are not guaranteed.
Snapshots are bounded to 16 MiB and fail rather than truncate history.

`spawn_agent { name: "review", resume: true }` reopens that owned worker name's
latest exact native session, never a guessed latest file or arbitrary path.
Resume is pinned to the recorded session; arbitrary session switches inside a
child are not automatically adopted as new parent-owned sessions.
An active or uncertain old process blocks resume; after parent restart, a still
present recorded PID also blocks it (no PID-reuse takeover). A new child object
gets fresh completion tracking even when name/PID repeats. Safe references are
retained in the parent's native session, bound to its exact session ID, capped
at 64 sessions; a fork cannot borrow its parent's child ownership.

Custom `systemPrompt` text is not duplicated into persisted reference receipts;
after parent restart it must be supplied again. Changed specialist definitions
require explicitly selecting the profile again. Credential scrubbing, namespace
anchoring and task/workspace schedule scope remain unchanged.

## Worker-to-parent coordination

Owned RPC children can use `subagent_ask_parent` (one blocking ask, timeout 1–300
seconds, default 60) and `subagent_notify_parent` (one-way). Explicit tool
allowlists still apply. `parentRequests: false` disables provisioning for new
children and rejects child-side calls when disabled there. This is not peer or
human relay: no Matrix credentials, Hub tab capability, or approval rights.

The protocol uses native RPC input/response records for questions and native UI
notifications for one-way notices/receipts, never stderr or raw stdout writes. Parent validation binds frames to the current, verified child
incarnation; requests are bounded/redacted and replay-limited. Asks wake the parent
through an explicitly untrusted custom follow-up; one-way notices do not trigger
a model turn. `rpc_send` with `parent_requests` lists pending asks; `reply` requires
`requestId` and `message` and answers only the matching native input ID, then
verifies the child's correlated receipt. Replies are never injected as model
prompts: a missing/reloaded input cannot fall through into a model turn.
Handled/queued alone is not delivery. Replies remain
coordination, never human approval. A notification may carry a completion signal,
but the parent must still reconcile the actual work.

Settlement emits `pi-subagents:settled` with child identity and an optional visible
notice, without automatically starting a parent model turn. Unexpected **OS
closes** without a completion signal raise the existing recovery follow-up;
deliberate stops do not. Child-supplied fake process-exit records are not receipts.
`list_spawned { history: true, sort: "cost" }` derives bounded metadata on demand
from up to 64 native sessions; inherited prefix usage is excluded. No transcript
copies, background history watcher or inferred costs. Unreadable/invalid/>2 MiB
histories are marked unavailable, not zero-cost.

## Lifecycle, privacy and output bounds

Shutdown/reload stops owned children (abort → wait → SIGTERM → wait → SIGKILL),
then Agent Hub drains messaging via `pi-agent-hub:before-channel-shutdown` in either
extension load order. Uncertain termination retains the slot. `workspace` scope
opts into schedule delivery, not independent ownership; both scopes stop with
the parent. Standing interactive agents remain the Hub sidebar's responsibility.

Optional Hub parent identity is read-only, session/PID matched and unambiguous;
it requires a `0700` registry and `0600` regular files, rejects symlinks, and reads
at most 64 KiB plus a detection byte. Unsafe state is ignored, never repaired or
deleted. Without Hub, a session-local parent ID preserves valid inherited namespace.

Capsules are labelled background, secret-redacted and capped at 4,000 characters;
they never grant permissions. Recent output keeps at most 100 events / 1 MiB;
stderr chunks are capped at 64 KiB. Complete UTF-8 RPC frames are bounded to 8 MiB;
oversized/unterminated frames terminate the child without forwarding partial data.
Child history is never deleted. These are local process/context controls, not an
OS boundary against hostile same-UID processes.

## Development

Start at [`index.ts`](index.ts) for lifecycle wiring,
[`spawner/spawner-tools.ts`](spawner/spawner-tools.ts) for parent tools, and
[`parent-channel.ts`](parent-channel.ts) for child-side ask/notify.
Run `npx vitest run tests/subagents` from the repo root. See
[decision 074](../../docs/decisions.md) for ownership, native lineage and
parent coordination.

## What this does NOT do

No peer transport ownership, independent standing-pane lifecycle, human relay,
automatic topology/fork-on-decision orchestration, live settings migration,
worktree/container isolation, or completion guarantee.

The registered tools, package entrypoint, routing environment and documented
[`lib/session-lineage.ts`](lib/session-lineage.ts) snapshot seam are public;
`spawner/` and native reference receipts are implementation details.
