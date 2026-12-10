# Skills

Reusable agent guidance. Each skill is a directory with a `SKILL.md` (frontmatter
`name` and `description`, then instructions).

Pi discovers these through the root package manifest (`"skills"` in
`package.json`). Extension-specific skills stay inside their extension.

| Skill | Purpose |
| --- | --- |
| `create-agent` | Add or remove independent standing Pi agents through the Agent Hub Zellij sidebar; not for temporary RPC workers |
| `tui-design` | Terminal UI design |

[Kanban](../extensions/pi-kanban/skills/pi-kanban/SKILL.md) bundles its own skill.
The [Pi Fleet skill](../fleet-mcp/agy/skills/pi-fleet/SKILL.md) belongs to the
separate Antigravity plugin. Retired skills remain in Git history.
