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

# one extension only (choose one; make setup-package uses user scope)
make setup-package PACKAGE=pi-goal
pi install /absolute/path/to/pi-tools-and-skills/extensions/pi-goal
```

## Pre-release checklist

1. Update `CHANGELOG.md` with the release date and migration notes. Bump the root and extension package versions together and refresh `package-lock.json`.
2. From a clean checkout of the candidate commit, run `npm ci` and `make ci` (includes `make secret-scan`). Confirm CI is green for that same commit on `main`.
3. Verify the remote umbrella install, not just the local install covered by `npm test`. From a disposable directory with an isolated `HOME` and `PI_CODING_AGENT_DIR`, run `pi install git:github.com/tS7hKamAYL84j91/pi-tools-and-skills@<candidate-sha>`. Start Pi there and confirm `/agents` and `/goal` are registered without extension errors. Leave live settings unchanged.
4. Optional: run the manual Matrix homeserver smoke test if Matrix changed.

## Tag the release

From the clean checkout of the verified candidate commit:

```bash
VERSION=$(node -p "require('./package.json').version")
git tag -a "v$VERSION" -m "Release v$VERSION"
git push origin "v$VERSION"
```

The tag is the release artifact. There is no publish job, no NPM token and no
trusted-publisher configuration; consumers install from Git.

## Rollback

Re-point consumers at the previous tag or commit and fast-follow with a patch.
