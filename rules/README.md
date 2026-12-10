# Semgrep Rules

Custom Semgrep rules for agent-generated code review.

```sh
make semgrep-scan   # or: npm run security:semgrep
```

`custom/` holds the active rules: `unsafe-eval`, `secret-literals`,
`path-traversal`, and `command-injection`. [`scripts/semgrep-scan.mjs`](../scripts/semgrep-scan.mjs) runs them against
`extensions/`, `lib/`, `tests/`, and `scripts/`. A passing scan covers those targets,
not the entire checkout. Add rules for concrete unsafe behavior, not style.
