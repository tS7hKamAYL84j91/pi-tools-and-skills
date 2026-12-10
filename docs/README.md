# Docs

- [Architecture](architecture.md) — state ownership, dependencies, trust boundaries, and the checks that enforce them.
- [Decisions](decisions.md) — historical rationale, not current behavior.
- [Current work](../TODO.md) — open actions and decisions.

For installation, start at the [root README](../README.md). For commands,
configuration, and limits, see the [package guides](../extensions/README.md).

Recover anything no longer in the tree with:

```bash
git log --all --oneline --name-only -- docs
git show <commit>:<historical-path>
```
