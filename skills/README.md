# Skills

Reusable agent guidance. Each skill is a directory with a `SKILL.md` (frontmatter
`name` and `description`, then instructions).

Pi discovers these through the root package manifest (`"skills"` in
`package.json`). Extension-specific skills stay inside their extension.

| Skill | Purpose |
| --- | --- |
| `create-agent` | Add or remove independent standing Pi agents through the Agent Hub Zellij sidebar; not for temporary RPC workers |
| `fire-review` | Focused code review |
| `tui-design` | Terminal UI design |

These three skills are shared. Fleet-specific Kanban guidance remains bundled
with `extensions/pi-kanban`; dormant guidance survives in Git history.
