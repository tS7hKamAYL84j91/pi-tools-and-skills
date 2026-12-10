# Deterministic Evaluation Harness

This directory contains deterministic tool evaluations and offline benchmark
fixtures. It runs in CI without live LLM or network calls.

## Scope

- **Tool executions:** output bounds, false triggers, parameter handling, and adversarial resilience.

## Adding tests

1. Add fixtures simulating LLM output or user input.
2. Keep assertions completely deterministic.
3. Update a fixture only for an approved contract-baseline change.

The Goal benchmark's offline wrapper also runs Python fixture and fake-RPC tests.
For opt-in local ARM64 direct-vs-Goal trials, see [the runner guide](../../benchmarks/goal.md).

Live trials are not CI evidence. Keep private trial data out of Git.
