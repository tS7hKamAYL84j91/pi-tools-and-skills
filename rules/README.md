# Semgrep Rules

Static security checks for command injection, path traversal, unsafe evaluation, and hardcoded credentials.

```sh
make semgrep-scan   # or: npm run security:semgrep
```

Both commands run `custom/` against `extensions/`, `lib/`, `tests/`, and `scripts/`,
not the entire checkout. Findings fail the scan. Install Semgrep separately or
set `SEMGREP_BIN` to its executable.
