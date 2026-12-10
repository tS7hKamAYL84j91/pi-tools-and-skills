# Benchmarks

Evaluation-only runners live here. They are excluded from the published Pi
package (`package.json`'s `files` allowlist) and never imported by runtime code.
Installation and maintenance utilities stay in `scripts/`.

Use `npm run benchmark:goal -- ...` for the [Goal benchmark](goal.md). The default is a dry run; live execution requires `--execute`.

`goal-benchmark-verify.py` is a benchmark-only trusted bundle verifier, not an
operator verifier automatically installed into Goal.

## Offline checks

```sh
npm test -- tests/evals
python3 -B tests/evals/goal_benchmark_test.py
```

Offline tests stay in `tests/evals/` and run under normal `npm test`: frozen
fixtures, synthetic results and fake RPC children, never live providers.
Goal retains the original private trial sessions. Never commit private outputs.
Passing an experiment does not prove operational completion or general superiority.
