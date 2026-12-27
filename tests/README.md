# Tests

Offline tests. No live providers, homeservers or model calls.

```sh
npm test                 # all Vitest suites
npm run test:mjs         # Node --test suites (node:test, offline)
npm run test:py          # hermetic stdlib Python suites
npx vitest run tests/<dir>   # one Vitest area
```

The Node `--test` suites (`tests/*.test.mjs`) and the Python suites
(`tests/*_test.py`) are not run by Vitest; CI runs them via `npm run
test:mjs` and `npm run test:py`. Two standalone fixtures (`matrix-authority-sdk.mjs`,
`matrix-voice-e2e.mjs`) are excluded: they load the globally installed Pi SDK /
local engine bundles that a fresh CI container does not provision. `matrix_pcm_test.py`
needs `numpy`+`soxr` and is likewise not in the stdlib-only Python runner.
The local voice SDK test skips without that global install. The Gemini handoff
regressions run under `test:mjs` with a clean environment and the lockfile SDK;
they require neither global Pi nor a provider. Run the
Pipecat and LiveKit regression scripts in their optional pinned environments.

## Layout

- `agent-hub/`, `automations/`, `boost/`, `goal/`, `kanban/`, `matrix/`,
  `subagents/`, `session/`, `lib/` — behaviour for the matching source area.
- `architecture/` — fitness functions for dependencies, state ownership and
  documentation hygiene.
- `runtime/`, `shared/` — cross-cutting runtime and registration checks. `shared/soak.test.ts` exercises real Maildir delivery, acknowledgement, cleanup, and registry reads under a temporary directory.
- `adversarial/` — regression tests for trust boundaries and input limits.
- `fixtures/`, `helpers/` — shared test data and utilities.

Tests import production code directly; deep file paths are not public API.
