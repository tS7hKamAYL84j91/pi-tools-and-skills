# Pi Context Focus

`context_focus` is inactive by default. In a Pi session where the operator has
explicitly enabled it, the model can call `{"action":"focus"}` to list eligible
IDs, then `{"action":"focus","ids":["…"]}` to select up to 12. The next request
and later requests use short, reversible placeholders. `{"action":"restore"}`
shows the complete original view again. Deactivation, branch navigation, native
compaction, or a stale selection returns to the unmodified view.

Only older, successful, standalone text results from `read`, `grep`, `find`, or
`ls` are eligible, and an exact newer copy from the same inspection must remain
visible. This preserves unique evidence without trying to classify arbitrary
prose. The two latest assistant groups and all incomplete, mixed, error, image,
and structured results stay pinned. The selection lists no result bodies and
is disabled for request views above 512 conversation messages.

## What this does NOT do

No session writes, prompt/tool/model changes, automatic pruning, or new
compaction policy. This is a reversible request view, not redaction: original
results remain in Pi history. Native compaction and context-size checks still use
the canonical transcript, so focusing cannot prevent native compaction.

Offline check: `npm test -- tests/pi-context-focus-tools.test.ts`.
