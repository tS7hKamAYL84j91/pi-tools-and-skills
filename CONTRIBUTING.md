# Contributing

Personal repo — PRs and issues are welcome. Keep changes small, focused, and simple (KISS).

For agent prompts, use a Freehand approach: state the goal, hard constraints,
and how to verify the result; leave the method to the agent.

## Change an extension

Start in its [package README](extensions/README.md) and `index.ts`. Trace the registered tool or command to its handler. Keep behavior with its owner; use [shared contracts](lib/README.md) where more than one package needs them. See [architecture](docs/architecture.md) before changing who can access state or grant approval.

From the repo root, run the focused test named in the package README (see the [test guide](tests/README.md)). For a registration or package-layout change, also check the real package boundary; for example:

```sh
make check-package-imports PACKAGE=extensions/pi-goal
npm test -- tests/shared/extension-registration.test.ts tests/shared/package-imports.test.ts
```

A public tool change should reach the tool description, package README, and a test of the observable result (including rejection if it writes data or crosses a permission boundary). Update the [extension index](extensions/README.md) when ownership changes and [release notes](CHANGELOG.md) for user-visible changes. Verify retained behavior before retiring a feature. Document results and limitations rather than telling the agent how to reason.

Before opening a PR, run:

```sh
make check
make test
git diff --check
```

Do not include secrets, credentials, or live deployment config.
