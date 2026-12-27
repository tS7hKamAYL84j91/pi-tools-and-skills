---
name: fire-review
description: Use for FIRE reviews, codebase simplification or release readiness. Rank risks by user impact and recommend the smallest verifiable fix.
license: MIT
metadata:
  author: pi-tools-and-skills contributors
  tags: [code-review, simplification, release-readiness]
---

# FIRE review

## Purpose

Help the user decide **what to ship, change, keep or cut**. Start with the
outcome someone needs, not the shape of the code. A smaller design is only
better if it still delivers that outcome and preserves required safeguards.

## Prerequisites

Use the requested scope and available source, diff, tests or acceptance criteria.
No special tools or services are required. Infer the intended result from the
request and current evidence. Ask only if ambiguity would change the decision.

## Instructions

1. **Define success.** Name who needs what to happen, under which conditions,
   and what observable result would prove it. State any material assumption.
2. **Trace the outcome.** Check the working tree and follow the relevant path
   from entry point through callers and dependencies to the result the user
   actually receives. Check the most consequential failure or retry path too.
3. **Apply Dan Ward’s FIRE principles where they change the decision.**
   Do not produce four reports.
   - **Fast:** What delays the first useful result or feedback that it works?
   - **Inexpensive:** What recurring work, compute or support cost can go away?
   - **Restrained:** What can be omitted without losing a required capability?
   - **Elegant:** Can one clear rule replace competing paths or special cases?
4. **Challenge the finding.** Look for an existing safeguard or a caller that
   needs the apparent complexity. Run the smallest safe reproduction or relevant
   test. Compare expected and observed results. Label unverified risks as such.
5. **Recommend the smallest effective change.** Say what improves, what must
   stay intact and how to verify success. Quantify the benefit only if measured.
   Prefer keeping working code to churn with no demonstrable benefit.

> **Optional guidance:** Elon Musk’s five engineering steps can help spot waste:
> question requirements, remove unnecessary work, simplify what remains,
> shorten the feedback cycle, then consider automation. Use these as prompts,
> not a checklist. What would actually improve the user’s outcome?

## Deliver the decision

Lead with the answer and its strongest reason. Rank findings by consequence
and likelihood, not lines changed. For each, connect **impact → evidence →
action → acceptance check**. Cite source locations or observed test results.
Separate blockers from optional improvements. Close with checks run and material
unknowns. If nothing warrants action, say so rather than inventing cleanup.

For release decisions only, use one verdict:

- **PASS** — no blocker found in the checked scope.
- **PASS with follow-ups** — safe to ship within scope; improvements can wait.
- **CONDITIONAL PASS** — ship only after specific, verifiable conditions are met.
- **BLOCKED** — a demonstrated defect or failed required gate prevents shipping.
- **NOT REVIEWED** — insufficient evidence to judge readiness.

## Examples

```text
/skill:fire-review Can we ship the new export retry logic?
```

Illustrative result, not a real test run:

```text
BLOCKED — a retry can charge the customer twice for one export.
The timeout test recorded two charges after the first reply was lost.
Reuse the original payment request ID on retry; keep the timeout guard.
Verify by dropping the first reply: one charge, one downloadable export.
Not checked: concurrent exports from separate devices.
```

## Limitations

Review only unless fixes are requested. Stay inside the authorised scope;
preserve uncommitted work, history, safety checks and approval gates. Never
inspect credentials, private logs or excluded state. A verdict is not permission
to deploy. Do not create reports or initiate workflows unless requested.

## Troubleshooting

- **A check cannot run:** name the missing prerequisite and the smallest check
  that would resolve the uncertainty. Missing evidence is not a demonstrated bug.
- **Tests pass but the outcome is unclear:** check what the receiver observes,
  not just an internal success flag. If that boundary is unavailable, say so.
- **A simplification removes a safeguard:** reject it or narrow it until the
  failure case is still covered.
