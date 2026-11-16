# Subagents improvements: intent and acceptance

Jim authorized implementing the Subagents improvements on 2026-11-14. This
records the implementation contract, not operational rollout or model defaults.

## Boundaries

Subagents owns local RPC children; Agent Hub owns peer messaging and standing
panes. No orchestration service, scheduler, implicit worktree, automatic retries,
model substitutions, live settings migration, credential access, or history
rewrites. Fork/clone is conversation lineage, not isolation. Full-history sharing
is explicitly requested, not the default. Existing human close gates remain.
Fork-on-decision orchestration is deferred. Jim explicitly approved optional
worker-to-parent messaging and the standing-agent bootstrap policy on 2026-11-14;
neither grants human relay or automatic live provisioning.

## Ordered implementation

1. **Routing and admission:** `subagents` settings configure classification routes
   and `maxWorkers`; cap precedence is Pi settings, environment, built-in default
   three. Invalid explicit settings/routes fail visibly. Explicit caller models
   win; unconfigured routes preserve host defaults. Admission counts live owned
   processes and pending launches, rejects rather than queues, and frees failed
   launches. Topology is advisory, not an implemented dispatcher.
2. **Specialists:** named Markdown files use official name/description/tools/model
   frontmatter plus a system-prompt body, user and explicitly trusted project
   scope. No glob overlays. Caller overrides are explicit; profile tool
   restrictions never silently broaden because parsing failed.
3. **Resume:** restart an owned exited child's exact persisted session in its
   existing name slot. New process identity means new completion state. No
   guessing the latest file, arbitrary parent-session resume, or history deletion.
4. **Fork/clone:** clone the current parent branch or fork at an explicit entry
   without navigating/mutating the parent's leaf. Preserve native entries and
   model-visible history, append child instructions, and start the child on its
   new session file. Reject unsafe model/provider crossings where privacy cannot
   be established. Shared working directory is explicit; no isolation claim or
   unconditional prompt-cache claim.
5. **Standing bootstrap:** keyboard and provisioned MCP use the same validated
   New operation, with optional profile/model/initial prompt and explicit lineage
   input. Keep tab binding, revalidation, scrubbed environment, uncertainty rules,
   and human c/y close. Source snapshots require a published active-leaf cursor;
   a disk file's last entry is not proof of the lead's current branch.
6. **Observability:** bounded per-child settled notifications, native
   `get_entries` cursor access, and on-demand owned-session metadata/cost summaries;
   never duplicate raw transcripts or treat queued/exit-zero as work completion.

## Validation

Hermetic tests exercise registered tools, admission races/failures, unavailable
routes, profile restrictions, native session fork/resume context, cursor RPC and
incarnation-specific notifications. No real provider calls. Native host/session
acceptance must use isolated fixture sessions and preserve live history. Final
checks: `npm run check`, `npm test -- --maxWorkers=1`, `git diff --check`, bounded
secret scan and independent standing QC evidence. Live enablement is separate.
