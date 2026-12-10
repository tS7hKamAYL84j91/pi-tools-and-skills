# Current work: Git-only distribution

- [ ] Run a fresh `npm ci`; previous checks used existing dependencies.
- [ ] Run `make secret-scan`.
- [ ] Verify the remote umbrella with `pi install git:github.com/tS7hKamAYL84j91/pi-tools-and-skills` and confirm command registration in isolated settings.
- [ ] Cut the Git-only release: confirm `main` is green, update the changelog,
  bump the root and extension versions together, then tag and push using the
  [release checklist](RELEASING.md). Do not publish to a registry.
- [ ] Resume the paused Goal only when ready; its configured completion hook must run.

Leave live configuration, model defaults, schedules, and residency unchanged.
See [decisions 067 and 068](docs/decisions.md) for distribution and link validation.
