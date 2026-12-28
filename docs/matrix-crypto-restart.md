# Matrix encryption: device persistence gate

This is an isolated capability check, not an encrypted Pi transport. Do not reuse a live user, access token, profile or device. The active Matrix adapter is unchanged.

With Node 25.8.0, `matrix-js-sdk` 41.9.0 and `@matrix-org/matrix-sdk-crypto-wasm` 18.3.1, run:

```sh
env -i PATH="$PATH" HOME=/nonexistent PI_OFFLINE=1 node tests/matrix-crypto-restart.ts
```

Expected here: exit 2, `IndexedDB unavailable`. The same offline user and device identifiers produce different Ed25519 and Curve25519 identity keys in separate in-memory processes. The SDK explicitly documents a new login/device on each restart in this mode (`matrix-js-sdk/README.md`, “End-to-end encryption support”). `src/client.ts` selects a database prefix or null and `src/rust-crypto/index.ts` opens IndexedDB or memory. A sync cursor, access token, database prefix or storage password alone cannot persist the device. Do not silently use memory or fall back to plaintext.

## Browser control

Use only the approved Linux arm64 host with its preinstalled Chromium headless shell, Playwright modules and pinned local container image. No installation, network or personal browser profile is needed. Set the two variables to the approved runtime directories, not a profile:

```sh
env -i PATH="$PATH" HOME=/nonexistent RAYON_NUM_THREADS=1 \
  MATRIX_TEST_CHROME_DIR="$MATRIX_TEST_CHROME_DIR" \
  MATRIX_TEST_PLAYWRIGHT_MODULES="$MATRIX_TEST_PLAYWRIGHT_MODULES" \
  node tests/matrix-browser-restart.ts
```

The isolated browser bundle uses the same SDK with real IndexedDB and an ephemeral storage key supplied again on restart. Two separate Chromium launches with the same disposable profile retained both public identity keys. A third launch with a different profile and the same account/device identifiers and storage key changed both keys. The profile lives on container tmpfs. The host receives only the outcome.

## Disposable peer verification

Q reported a successful run of `tests/matrix-peer` on isolated Synapse (bundle `matrix-peer-01`, manifest SHA-256 `6d127432e0ce3f008cc00f4eec945839c71763bd9e288dcf78dc99b10d5a2e37`). Two independent Chromium profiles each saw one peer device, compared interactive SAS, and exchanged encrypted text. Both browsers restarted without another login or a trust override. Both identities and peer trust matched; historical and fresh messages decrypted. The runner exited 0 and the disposable browser container was removed. QC reviewed the harness separately, not the running server. An SDK device snapshot is not a server-wide device census.

The runner is for the fixture owner only. It uses an isolated internal network, fixture-only login injection, pinned TLS and disposable profiles. Never use it with production accounts. The supervisor retained the storage keys in memory across browser restarts.

**Not proven:** custody across supervisor or host restarts, stock Element interoperability, cross-signing, encrypted media, or persistent Node adapter support. Keep the normal route unchanged while these gates remain open.
