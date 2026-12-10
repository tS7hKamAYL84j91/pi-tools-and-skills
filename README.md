# pi-tools-and-skills

Extensions, skills, and prompt templates for [Pi](https://github.com/earendil-works/pi), plus standalone tools for Zellij and Fleet. Deployment config is not part of this repo.

## Find the right tool

- **Message peers, delegate to a worker, verify a goal, or schedule work:** use the [extension index](extensions/README.md). Each package README owns its commands, settings, scope, and limits.
- **Manage standing agents in Zellij or connect an external MCP client:** see the [Agent Hub pane](agent-hub-pane/README.md) or [Fleet MCP](fleet-mcp/README.md).
- **Reuse agent guidance:** see [skills](skills/README.md) and the `/` command templates in [`prompts/`](prompts/).

## Set up Pi

Requires Node.js 22.19+ and Pi 1.0.1; the `make setup` helpers also need Python 3.

```sh
git clone https://github.com/tS7hKamAYL84j91/pi-tools-and-skills.git
cd pi-tools-and-skills
npm ci
```

| I want to… | Command and scope |
| --- | --- |
| Enable Agent Hub, Subagents, Goal, skills, and prompts for my user | `make setup` → `~/.pi/agent/settings.json` |
| Enable that same set for one project | `make setup PROJECT=<dir>` → `<dir>/.pi/settings.json`; requires Pi project trust |
| Enable one extension | Check its scope in the [extension index](extensions/README.md). For a project install, run `pi install --local <package-path>` from the project. For user scope, `make setup-package PACKAGE=<name>` supports the packages listed in `make help`. |
| Load the whole checkout | Use the [umbrella install](RELEASING.md#distribution). It loads more than `make setup`; use it only where all extensions are wanted. |

Verify the source and extension filter in the intended settings file. Then start Pi in that scope and check that the package's documented commands or tools are available; registration alone does not prove runtime readiness. Setup does not provision credentials, models, or external services.

Use `make setup-clean` (with the same `PROJECT=<dir>` if set) to undo `make setup`. When switching to the umbrella install of the same checkout, first remove the filtered entry with `pi remove <path>`; installing over it preserves the filter. Use `--local` for both Pi commands if the entry is project-scoped.

## Maintain the repo

- **Before editing:** read [AGENTS.md](AGENTS.md) and the local README. See [architecture boundaries](docs/architecture.md) for ownership, [shared libraries](lib/README.md) for reusable code, and [TODO.md](TODO.md) for active work.
- **Verify a change:** run `make check`, `make test`, and `git diff --check`. See [tests](tests/README.md) for focused runs, [benchmarks](benchmarks/README.md) for opt-in experiments, and `make help` for other targets.
- **Prepare a release:** see [contributing](CONTRIBUTING.md), the [release checklist](RELEASING.md), and [migration notes](CHANGELOG.md). See the [decision log](docs/decisions.md) for historical rationale.

Run Pi only in a trusted environment; these packages do not sandbox it. See [security](SECURITY.md) and the [MIT license](LICENSE).
