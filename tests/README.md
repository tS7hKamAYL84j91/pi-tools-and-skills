# Tests

Offline tests. No live providers, homeservers or model calls.

```sh
npm test                 # all tests
npx vitest run tests/<dir>   # one area
```

## Layout

- `agent-hub/`, `automations/`, `boost/`, `goal/`, `kanban/`, `matrix/`,
  `subagents/`, `session/`, `lib/` — behaviour for the matching source area.
- `architecture/` — fitness functions for dependencies, state ownership and
  documentation hygiene.
- `runtime/`, `shared/` — cross-cutting runtime and registration checks. `shared/soak.test.ts` exercises real Maildir delivery, acknowledgement, cleanup, and registry reads under a temporary directory.
- `adversarial/` — regression tests for trust boundaries and input limits.
- `fixtures/`, `helpers/` — shared test data and utilities.

Tests import production code directly; deep file paths are not public API.
