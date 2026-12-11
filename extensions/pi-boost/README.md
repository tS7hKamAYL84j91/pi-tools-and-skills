# Pi Boost Extension

Switch to a boost model, run a prompt, switch back (ADR-057).

## Using it

Boost is an operator slash command, not an agent tool. For example, `/boost Explain why this test flakes` sends that prompt without extra framing. It changes the model for the current run, not the configured default. Use `/boost status` to inspect the lease without spending a yield.

**Maintainers:** [index.ts](index.ts) handles dispatch and restoration; [lease-state.ts](lease-state.ts) owns the budget. From the repo root, run `npm test -- tests/boost`.

## Modes

Plain prompt injection is the default. The first word selects an opt-in mode
when it is `plan` or `challenge`:

- `/boost <prompt>` — default: sends your prompt verbatim to the boost model with no extra framing.
- `/boost challenge <prompt>` — challenge prior assumptions, inspect the underlying problem, then offer two or three alternative approaches and one concrete useful next move.
- `/boost plan <prompt>` — produce a concise, actionable TODO plan written to
  `TODO.md`: concrete steps, their dependencies, and the first step. **Planning
  does not authorize execution** — the frame authorizes writing `TODO.md`, but
  forbids implementing, editing other files, or acting; you review the plan first.
- `/boost plan` or `/boost challenge` with no prompt — boost the most recent real
  user problem from the session (boost-injected prompts are skipped; the text is
  truncated, never the whole history). With no prompt and no recent problem,
  the boost is denied without consuming a yield.
- Ambiguity: a free-text prompt that happens to start with `plan` or `challenge` selects that mode — rephrase or quote if starting with those words is unintended.
- `/boost` or `/boost settings` — select **Boost model** and press Enter for Pi's actual `/model` selector (search, scoped/all toggle, catalog refresh). Pick a model or press Esc to return to settings; selection changes only `boost.model`, not the active session or Pi's default model. The next rows configure max yields and **Lease time (minutes)**: 5, 10, 15, 30, or 60.
- `/boost status` — show lease state, yields, configured duration, and model configuration.
- `/boost reset` — reset the yield count; also retries baseline restoration if a restore failed.
- `/boost clear` — clear the configured boost model (back to auto).

## Optional thinking override

Set `"thinkingLevel": "high"` inside the `boost` block in
the active Pi agent directory’s `settings.json` (normally `~/.pi/agent`; honors
`PI_CODING_AGENT_DIR`). Boost refuses to rewrite unreadable or malformed settings.
Accepted values: `off`, `minimal`, `low`, `medium`,
`high`, `xhigh`, `max`. Omit it to keep Pi's normal model-switch behavior; invalid
values are ignored. Boost applies the override after switching models and does
not send the prompt if the selected model cannot use that level.

With the override enabled, Boost restores the exact prior session thinking
level after restoring the original model, including on dispatch failure or
shutdown. If restoration fails, `/boost reset` retries it. Pi's configured
defaults are not changed.

## Lease behavior

- An accepted `/boost <prompt>` starts a fresh lease and yield budget, even before expiry or after exhaustion. This also applies to `/boost plan <prompt>` and `/boost challenge <prompt>`; the new prompt consumes the first yield. Failed dispatch restores the previous timer and yield count; unavailable/unauthenticated models do not reset an unexpired lease.
- Context-only `/boost plan` and `/boost challenge` spend the existing budget. Every accepted boost restarts the expiry timer (default 10 minutes). The next `/boost` or boost request automatically renews an idle expired lease; `/boost status` is read-only.
- Duration changes apply to the current lease too, measured from its latest accepted prompt. Settings persist as `boost.leaseMinutes`; integer values 1–60 are accepted, invalid values fall back to 10.
- The lease is **not a model-switch timer**. Boost restores the baseline on Pi's
  `agent_settled` event, never in the middle of retries or queued follow-ups.
  No completion polling or settle timeout is needed.
- If the session ends mid-boost (`reload`, `new`, `resume`, quit), the shutdown
  handler restores the baseline too, so the next session does not start on the
  boost model. Restoration stays best effort there because the UI may already be gone.
- Powerline shows only lease state and remaining yields: `Boost off · 3 left`, `Boost active · 2 left`, `Boost expired · 2 left`, `Boost blocked · restore failed`.
- Max yields is hard-capped at 3 per lease. After exhaustion, supply a new explicit prompt, use `/boost reset`, or wait for expiry before another context-only boost.
- If baseline restoration fails, boost blocks further dispatch until `/boost reset` retries the restore.

## What this does NOT do

- Does not spawn child processes.
- Does not use fusion panels or judges.
- Does not persist yield state across sessions.
- Does not replay your prompt on reset.
