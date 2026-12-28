# Gemini Live provider subprocess (TypeScript)

## Release pins and owner binding

This is a source candidate, not authorization to enable a listener, deploy, send messages or spend. Verify an independently supplied SHA-256 of `docs/voice-gemini.sha256`, then run `sha256sum -c docs/voice-gemini.sha256` from the repository root and `sha256sum -c SHA256SUMS` inside `matrix-rtc/`. This scoped list does not re-certify the legacy voice manifest or any installed runtime.

- Pin the reviewed absolute Node 25.8.0 executable, root lockfile (Matrix SDK 41.9.0, `ws` 8.23.2), `matrix-rtc/package-lock.json` (`@livekit/rtc-node` 1.2.4, FFI bindings and matching Linux arm64 native package 0.18.0), `matrix-rtc/participant.ts` and `voice-app/gemini/provider.ts`. Provider model: `gemini-3.1-flash-live-preview`. No local engine fallback.
- Use `installMatrixVoiceOwner` for provider-only calls. Use `installPiVoiceOwner` from `voice-app/matrix-pi-owner.ts` only in an explicitly trusted launcher. Pin the originating TUI workspace, session, model, homeserver, private invite-only room, caller and voice device, SFU and private lease socket. Supply current admission and revocation, authenticated speech pins, custody and broker-drain callbacks. Never serialize callbacks or include credentials in settings, logs, argv or tests.
- Bind a private per-account/room/session ledger directory (0700). Supply `authorizeTranscript`, an approved read-only `consult`, `shareOutcome` backed by independently verified task status, and an existing private `send(room, caller, txnId, text)` capability. Confirm the same pinned recipient and event ACK before returning true. Denied or unconfirmed results must not disclose raw Pi content. Pending receipts retry on startup or explicit flush with the same transaction ID; no second action execution. Supply `reconcile` for interrupted owner runs. No new transport permission is implied.
- Only explicit `autoListen: true` bypasses manual arming. Automatic startup tries at most three times and uses one SDK client for up to 30 seconds of sync recovery. `renewableLease: true` requires issuer support: 60-second rolling deadlines, hard stop at receipt verification + 600 seconds. `membershipRefresh: true` also requires same-socket attestations and native hold support. Overlapping refreshes share one two-second hold; changed identity, missed deadline, or an in-flight command that prevents immediate hold ends the call.
- For an explicitly pinned automatic owner with **both** renewal and refresh, `readyLeaseAllowance: true` and corresponding issuer opt-in allow up to 30 seconds of setup. On the owner, `grant.mediaReady()` is a one-shot local latch after provider initialization and authenticated media verification, immediately before enabling microphone input and the ready cue. It is not a wire ACK. Before this latch `currentDeadline()` cannot exceed verification + 30 seconds. Thereafter it is the earliest of the rolling grant deadline, actual ready + 600 seconds and verification + 630 seconds. The issuer must still recheck at 30-second intervals and never grant more than 60 seconds ahead. Omitted flags and manual starts keep the original cap. All identity, membership, track and revocation limits still apply.
- Exact caller instruction “cancel the current voice task” snapshots the sole active action before authorization. Bind `requestCancel` to that task only. An interruption or hangup is not cancellation. A request is not confirmation. Progress is best-effort during idle pauses; completion is recorded privately, not inferred from generated speech.
- Rollback: `/matrix-voice stop`, then `/matrix-voice unload`; verify idle media, confirmed lease drain, no owned SDK, and retain the ledger. Never force-release a pending reservation. For a fresh owner omit automatic listening, renewal and Pi capabilities or restore the previous independently pinned bundle. Revalidate ordinary text/files, wrong-caller denial, revocation, duplicate startup, failure cue, verified receipt replay and stop before any approved activation.

## Provider transport

Spawn once per authenticated call with piped stdin/stdout/stderr. Use an absolute Node 25 executable and absolute script path, `cwd: '/'`, no script arguments for provider-only mode, and only the scoped `GEMINI_API_KEY` in the child environment (not argv or the URL):

```text
/absolute/path/to/node /absolute/path/to/pi-tools-and-skills/voice-app/gemini/provider.ts
```

The provider resolves the project-pinned `ws` 8.23.2 dependency locally. No `NODE_PATH`, Python, build step or shell is needed. The CLI sends the key only in the `x-goog-api-key` header and does not follow redirects. Caller authentication and media routing are upstream responsibilities.

After `{"type":"ready"}`, send UTF-8 JSONL. Each turn starts with `{"type":"start","turn":1}`, then one or more `{"type":"mic","turn":1,"pcm":"<base64>"}` lines, then `{"type":"end","turn":1}`. Each mic frame is exactly 640 raw bytes (20 ms, 16 kHz mono s16le). Turn IDs are positive, strictly increasing safe integers. Drain stdout concurrently. Each `audio` event includes `turn` and `pcm` (base64 for even chunks of at most 48,000 raw bytes, 24 kHz mono s16le). A normal next turn waits for `complete`, which requires at least 4,800 accumulated PCM bytes (100 ms, a duration floor, not speech detection). An `error` invalidates that turn's output; buffer until `complete` if playback must exclude partial output.

The provider sends the first 10 low-energy frames (RMS <150) immediately. It holds up to 42 further quiet frames, restores them in order when speech resumes, and discards them on `end`. This limits the quiet tail sent to Gemini to 200 ms without shortening pauses inside an utterance. It does not shorten the caller’s actual wait for the detector to end the turn.

To interrupt, send `{"type":"interrupt","turn":1}` and immediately discard any buffered local audio for that turn. A JSONL line already being written may finish; no subsequent old chunks or completion are emitted once the queued interrupt is observed. An interrupted active turn emits `error`. The next `start` can be queued immediately. Ordinary turns reuse one socket, but interrupt closes that socket before the next turn gets a fresh one. This avoids relying on an unverified provider ordering guarantee and discards the old Gemini conversation context. No old audio or commands are replayed, and replacement emits no second `ready`. No content from the old connection can be relabeled as the new turn.

Send `{"type":"shutdown"}` to close the call. On hangup or identity change, stop forwarding, discard pending audio and kill the subprocess if immediate teardown is needed. EOF without shutdown is an error. A nonzero exit invalidates the session. Open/acknowledgement waits are bounded at 5/8 seconds, capture at 25 seconds, reply at 20 seconds, idle at 60 seconds, and each send, write or close at 3 seconds. Stderr contains only a fixed diagnostic. No retries.

## Opt-in Pi tools

Append `--pi` to the same launch command. The default path still advertises no tools and does not request transcription. In Pi mode Gemini receives only `consult` and `request_action` declarations, each with one `interpretation` argument. Ordinary conversation should not call a tool. After a tool call and a nonempty finished Gemini **input** transcription, stdout emits:

```json
{"type":"request","turn":1,"seq":1,"kind":"consult","transcript":"What is the counter?","interpretation":"look up the counter"}
```

`kind` is `consult` or `request_action`; `seq` is a positive integer increasing over the life of the subprocess, including across WebSocket replacement. `transcript` comes only from `serverContent.inputTranscription` (not model text or output transcription). `interpretation` is an untrusted model suggestion. Neither is proof of identity or permission. The bridge must bind requests to the upstream authenticated caller and enforce its own authorization, approval and deduplication. Native Gemini call IDs stay inside the provider transport, never on the bridge. Only one bridge request can be pending and at most one `request_action` can be forwarded per turn.

Resolve the request on stdin with exactly one matching result while the turn is active:

```json
{"type":"result","turn":1,"seq":1,"status":"ok","text":"The counter is zero."}
```

`status` is a nonblank string of at most 32 UTF-16 code units; `text` is a string of at most 1,024. The provider maps the matching result to Gemini `toolResponse`; stale/duplicate/mismatched results are discarded. Action handlers should return the initial `status:"accepted"` synchronously when queued, not when finished. Subsequent progress is not a second `result`; the owner can speak it through a separate `update` turn below. The provider does not execute or cancel actions. Interrupting a pending request drops the voice-side result, not an action the bridge already accepted.

The provider waits up to 1.5 seconds after a tool call for a nonempty, finished input transcription, within the 20-second reply deadline. The correlated bridge result must arrive within that same reply budget; it does not extend it. Missing or explicitly unfinished transcription requires clarification. If the final flag is omitted, only a nonempty explicit “ask Pi” consultation may be offered as `provisional:true` after the grace period. The trusted owner must independently verify the entire utterance through `verifyConsult` before normal authorization. No verifier means denial. Provisional actions are forbidden. If a voice turn completes without a finished transcript, its socket is retired so late ASR cannot attach to the next turn. The accumulated transcript is capped at 2,048 UTF-16 code units and the interpretation at 1,024; oversize values are rejected rather than truncated. Do not include credentials in request, result, or update text.

### Missing action finality

An action with nonempty transcription but an omitted final flag emits `finalize_action` instead of `request`. It cannot authorize work. A missing verifier, explicit unfinished transcript, contradictory finality, provisional action, stale turn, forced duration cutoff, ambiguity or disagreement must not dispatch. `installPiVoiceOwner` accepts a trusted `policy.finalizeAction({callId,turn,pcm,signal})` returning `Promise<string | undefined>`. It receives only the bounded raw admitted utterance (16 kHz mono S16LE, under 15 seconds), not Gemini's interpretation or proposed transcript. Return the independently derived complete transcript or nothing. Do not retain the audio. The owner clears its buffer on completion, abort or a five-second deadline.

When configured, the finalizer must independently confirm **every** action. Compare exact NFC text ignoring letter case, leading/trailing spaces and repeated internal ASCII spaces; punctuation and numbers matter. Only the independently derived words reach the ordinary transcript authorization and task approval gates. Production must never use the synthetic fixture, an expected phrase or a provider flag as the verifier. A cancellation, hold, route loss or interruption during verification invalidates the result.

On disagreement, including punctuation alone, the bridge returns `unverified` and starts no task. The provider retires the tool session and requests this verbatim refusal on a tool-free voice connection: “I couldn’t verify the exact wording. Nothing was started. Please send the request in Matrix.” Nothing is pending for chat to approve. A later Matrix message is a fresh instruction subject to its normal permissions. Neither an outbound ACK nor a room message establishes the sending device.

### Speak owner progress while idle

In `--pi` mode the authenticated upstream owner can push one standalone voice turn:

```json
{"type":"update","turn":2,"text":"The reminder was saved."}
```

Send only while idle. `turn` must be the next owner-assigned ID, strictly greater than the previous caller or update turn; `text` is nonblank and at most 1,024 UTF-16 code units. No `start`, `mic`, `end`, or tool `result` is needed. The provider sends a JSON-encoded status string in Gemini `realtimeInput.text`, with instructions to speak it as data. The update uses a separate socket with no tool declarations or input transcription, and any unexpected tool call fails the turn rather than emitting a bridge request. This resets Gemini conversation context and adds the usual 5-second open and 8-second setup budgets. Once setup completes, the update has the same 20-second reply budget and 100 ms minimum audio as a caller turn. It produces the usual `audio` and `complete`/`error` events and accepts `interrupt` for its own turn. The owner update socket is retired before the next turn; the subprocess does not emit another `ready`.

## Offline injection and synthetic reply

```ts
runProvider(options: ProviderOptions): Promise<void>
// pi?: boolean (default false)
// input: AsyncIterable<Uint8Array> (UTF-8 JSONL)
// output(line: string): Promise<void> (one line including newline)
// connect(): Promise<ProviderSocket>
// ProviderSocket: async send(message: string), receive(): Promise<string>, close()
```

A fake socket returns `{"setupComplete":{}}` after setup, then can send `serverContent.modelTurn.parts` with inline `audio/pcm;rate=24000` data and `turnComplete:true` after `activityEnd`. Supply at least 4,800 bytes of synthetic PCM for success; use distinct bytes for different turns. To test exact wording in an authorized future call, put the phrase in the spoken input (e.g. “Reply with the exact words ‘the kettle is ready’”). The system instruction asks Gemini to answer the spoken user directly and preserve requested wording; it contains no preset answer.

```sh
node --test --test-concurrency=1 voice-app/gemini/*.test.ts matrix-rtc/protocol.test.ts
node tests/matrix-provider-offline.ts voice-app/gemini/provider.ts
node_modules/.bin/vitest run --maxWorkers=1 tests/matrix-{auto-listen,owner-bridge,pi-owner,pi-requests,refresh}.test.ts extensions/pi-matrix/tests/voice-{ring,lease-client}.test.ts
# With the separately pinned native dependencies only:
node --test --test-concurrency=1 matrix-rtc/participant.test.ts
```

### Synthetic speech lab only

`voice-app/gemini/speech.ts` is not loaded for calls. Its isolated lab uses Koffi 2.16.2 (install scripts disabled), `libespeak-ng.so.1`, `libvosk.so` SHA-256 `0e9df29f060a93cf3df3263a4d3635e1b75688a5fd84e86ade1599372e3c9597` and `model/` containing `vosk-model-small-en-us-0.15` (sorted `./` file checksum list SHA-256 `a1ac48cbbf4fba2e532fbf03aefa7b9205ceb2b35e9e94bcf293cdb064318e64`). These are supplied lab pins, not a local installation or a proof of speech delivery.
