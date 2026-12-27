# Matrix live media — offline integration handoff

Only the private owner can opt in with `liveProvider: { python, script, readApiKey }` (absolute pinned paths), the existing `authenticatedSpeech` pin and explicit live-media confirmation. Keep the normal pipeline bundle pinned. Omit `liveProvider` to use the original Pipecat path. This is not a deployment or an updated release manifest.

After admission and participant verification, the owner starts one isolated `python -IB script` per call, with no inherited credentials, Matrix join or Pi tools. The trusted owner's synchronous `readApiKey()` supplies only `GEMINI_API_KEY` directly to the provider child after authentication. No ambient fallback, argv, settings or logs. A missing or empty key fails closed. No live provider is included here.

UTF-8 JSONL, one flushed object per line. No logs on stdout. All PCM is canonical base64 mono signed 16-bit little-endian.

- Adapter → owner: `{"type":"ready"}` once within 12 seconds and before microphone admission. The existing participant plays its ready cue.
- Owner → adapter: `{"type":"start","turn":1}`, then `{"type":"mic","turn":1,"pcm":"…"}` (16 kHz, 640 bytes per frame), then `{"type":"end","turn":1}`. The existing speech detector supplies boundaries and pre-roll. Turn numbers increase within the call.
- Adapter → owner after end: `{"type":"audio","turn":1,"pcm":"…"}` (24 kHz, 2–48000 bytes per chunk), then `{"type":"complete","turn":1}` within 30 seconds. The bridge converts to 48 kHz, pads the final 20 ms frame and waits for local playout. `{"type":"error","turn":1}` fails the call.
- On new speech during a response, `{"type":"interrupt","turn":1}` precedes the next start. Cancel the old response; never retag late audio. The bridge clears local playback and ignores retired turns.
- On hangup or loss of authority: `{"type":"shutdown"}` then EOF. Close the provider and exit zero within 3 seconds. Unconfirmed teardown prevents lease reuse.

Offline check: `node --experimental-transform-types --test --test-name-pattern='live media:' tests/matrix-pipeline.test.mjs`. The fixture uses synthetic subprocesses, not an SFU or a provider. To exercise a trusted provider adapter with a fake WebSocket and dummy key, run `node --experimental-transform-types tests/matrix-persistent-offline.mjs /absolute/path/to/persistent.py` with its sibling `adapter.py` present.
