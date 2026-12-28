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

## Full supervisor restart and bounded media

`extensions/pi-matrix/encrypted-room.ts` is an explicit browser-only entrypoint, not registered on the default route. `openEncryptedDevice` requires `enabled: true`, a dedicated encrypted IndexedDB profile, separate trusted key custody and a pinned identity for resume. Never enroll automatically after a resume failure. `bindEncryptedRoom` requires a single pinned peer device, mutual cross-signing trust, an invite-only two-person Megolm room and a current sync. It checks outgoing ciphertext and authorization again at transmission. A non-clear SDK shield blocks incoming content even after successful decryption. The adapter exposes no tools or new messaging privileges.

The original two-profile SAS test did not establish owner signatures. In the stricter run, `matrix-peer-02` stopped on receipt. Diagnostic `04` confirmed successful decryption, matching device keys and an `UNSIGNED_DEVICE` shield. Q verified no existing signing identities. Both disposable accounts completed first-time SDK bootstrap and mutual verification without reset or another login. Never repeat bootstrap after partial setup; inspect existing state instead.

Q reported `matrix-peer-05` (manifest SHA-256 `c90346dbde71c8554e83f6c69b73df2e39aecb44645eb2eebddeeb9def846a44`) passed with two separate supervisor processes. The initial checkpoint was reconstructed from the original public identity pins and exactly five ordered encrypted sends after the baseline; the fresh process verified their contents. Q retained the same protected profiles and supplied storage keys separately. Both identities and trust persisted. Old text and four media payloads decrypted, then fresh reverse-direction text and all four media payloads passed. Each account had one visible device; reserved signing rows are not additional client devices. A scan found no tested plaintext key/token encodings in 158 profile files. This is not proof of absence in every format.

`matrix-peer-06` (manifest SHA-256 `100dc766f13f65de5da521c65734fe1fd7de824e1d5c3100cd9b85daab294a81`) repeated the checkpoint and restart unattended with the retained 05 profiles. The runner checks each account's authenticated `/devices` result before and after. Q's supervisor saved a validated checkpoint atomically, then gated resume on the profile scan and a separate Synapse census: exactly one visible device and three matched hidden signing rows per user. Both phases passed, including five fresh event IDs, without a new login, new bootstrap or manual recovery.

`matrix-peer-07` (manifest SHA-256 `909b21fb4761729918af713663484a7cfa0c89808407e8aedddc418ed23543b2`) tested a separate fresh pair. Q confirmed normal SAS verification and strict encrypted text with one visible device each, then added exactly one unsigned device to the second account. The original device remained verified, but the first client refused to send to the expanded recipient set and the unsigned device could not originate a send. Zero room sends reached the network during the negative phase. Neither original device was replaced or reset. Q confirmed fixture cleanup.

Media fixtures are deterministic byte arrays tagged as PNG, Ogg/Opus, MP4 and PDF. These check encrypted transport and byte equality, not codec playback. `encrypted-media.ts` uses the Matrix Rust SDK attachment API, bounds size before download and while reading, and rejects plaintext fallback. The fixture cap is 1 MiB. Run `node_modules/.bin/vitest run --maxWorkers=1 tests/matrix-encrypted-{media,room}.test.ts` for offline controls. QC verified 48 tests and reviewed the harness statically; Q alone ran the isolated Synapse fixture.

## Private CoAS handoff

The trusted Node owner can call `sendEncryptedLogin(binding, child.stdin)` from `extensions/pi-matrix/encrypted-owner.ts`. This is not a default extension or a new secret store. Pin the absolute `scripts/coas-secrets` path and a unique alias for each user/device in trusted launcher configuration, never from room content. The wrapper gets only `get` and the reference as arguments. Its environment is restricted to `/usr/bin:/bin`, `COAS_SECRET_BACKEND=keyring`, the explicit namespace, private `HOME` and `XDG_RUNTIME_DIR`, and the explicit Unix session-bus address. No ambient token, automatic backend, enrollment or key generation fallback is allowed.

Resolve `matrix-storage-key-<alias>` first (canonical standard Base64 of 32 bytes), then `matrix-token-<alias>` (dedicated login). On lookup failure the private child stdin is closed without writing. The child must consume one complete JSON line and EOF, not log the payload, convert `storageKey` to a `Uint8Array`, and use `openEncryptedDevice` with `enroll: false` and the separately trusted identity pin. Reject partial input or any user/device mismatch. The SDK checks `whoami` and stored identity before sync. Never supply a terminal, file or general-purpose output stream as the sink. Pipe delivery is not proof that the child accepted the identity.

Q exercised the pinned TypeScript handoff and existing wrapper against two synthetic aliases on a private GNOME keyring. Fresh D-Bus, owner and child processes received the correct individual frames before and after restart and explicit startup unlock, in reversed order. Missing or malformed key, missing token, explicit lock, cold locked daemon, no service, unavailable bus and automatic backend all refused with zero bytes delivered. This tested custody separately from the browser restart, not a production account or host reboot.

## Offline media controls and production boundary

The post-fixture media checks cover the exact 64-byte boundary and a 63-byte cap with zero upload/download attempts. Missing, non-integer, negative and over-cap sizes, invalid Matrix v2 metadata and plaintext alternatives are rejected before download. Header mismatch and HTTP errors cancel before the first body read. A 32+33 byte stream claiming 64 bytes cancels on the second read; short, interrupted and corrupt payloads return no plaintext. Integrity failure makes one download attempt and no fallback. The 51 offline controls and TypeScript check cover the stricter preflight; the server runs above used the earlier preflight.

## Stock Element Web to disposable Pi

Q verified an isolated exchange with a real, tool-free Pi SDK session and offline synthetic model. The owner used the CoAS handoff, held both profile and alias locks, and rejected a second lock acquisition for each. Stock Web verification used its running SDK and an independent seven-symbol comparison, not the interactive verification UI. The stock UI sent a fresh encrypted text challenge and decrypted the exact reply. Reopening the pinned browser profile did not deliver the same event to Pi twice. The fixture claims one event per kind before delivery; it does not recover an interrupted delivery.

The encrypted PNG check used decoded pixels. The voice-only continuation (`matrix-stock-04`, manifest SHA-256 `2987e359958d08dae1c9790bade7c327f8e9701d6a07acc9490041d24d9bdcd9`) required both prior claims to match, unchanged trust and no voice claim. After checking the earlier failed recording attempts had not committed audio, Q reported success on native HTTPS stock Web: synthetic Ogg/Opus speech decoded with unrestricted local Vosk, delivered once, and the exact encrypted response appeared in Web. Six alternating events and three inbound claims were confirmed. These are fixture results, not live phone, real user recording or production agent tests.

**Production remains unbound.** A separately approved persistent browser host must own the dedicated profile exclusively, recover its protected storage key and login independently after a host restart, and verify pinned identity and peer continuity. Bind only the approved HTTPS homeserver, private room and exact verified devices to an explicit Pi delivery route. Define event replay handling, revocation, aggregate media concurrency and private attachment storage/retention before exposing content. The disposable runner is not that host. Interactive verification UI, handset interoperability, host reboot/recovery and live activation are unproven. The existing Node route remains unchanged.
