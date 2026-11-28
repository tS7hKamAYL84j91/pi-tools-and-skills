# Release process

## Distribution

One distribution path: **Git**. Nothing is published to a registry.

- Umbrella: install the whole checkout — all extensions, skills and prompts.
- Individual: install one `extensions/pi-<name>` package without the umbrella.

A `git:` ref installs the umbrella, not a subdirectory. To install from a local
path, clone the full repository at the desired ref and run `npm ci` at its root.
Individual extensions still use shared `lib/` code from the checkout.

```sh
# umbrella (choose one)
pi install /absolute/path/to/pi-tools-and-skills
pi install git:github.com/tS7hKamAYL84j91/pi-tools-and-skills

# one extension only (choose one)
make setup-package PACKAGE=pi-goal
pi install /absolute/path/to/pi-tools-and-skills/extensions/pi-goal
```

## Versioning

The root package and every extension share one semantic version. Bump them
together before tagging.

## Pre-release checklist

1. `main` is green (`make ci`).
2. Update `CHANGELOG.md` with the release date and any migration notes.
3. Bump `version` in the root and all `extensions/*/package.json`.
4. Optional: run the manual Matrix homeserver smoke test if Matrix changed.

`npm test` uses the lockfile Pi to install the local umbrella and standalone
`pi-goal`, then checks representative command registrations in isolated offline
sessions. This does not verify a remote `git:` install.

## Tag the release

```bash
VERSION=$(node -p "require('./package.json').version")
git tag -a "v$VERSION" -m "Release v$VERSION"
git push origin "v$VERSION"
```

The tag is the release artifact. There is no publish job, no NPM token and no
trusted-publisher configuration; consumers install from Git.

## Rollback

Re-point consumers at the previous tag or commit and fast-follow with a patch.
