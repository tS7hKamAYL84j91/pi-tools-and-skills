# Matrix live media — TypeScript offline handoff

The trusted owner supplies `participant: { node, script }`, `liveProvider: { node, script, readApiKey }`, the existing `authenticatedSpeech` pin and explicit live-media confirmation. Pin absolute Node 25.8.0 and `.ts` paths. Omit `pipeline`: this path has no local bundle checks, Python process, Pipecat fallback or Pi tools. Stop and unload before changing back to a separately pinned legacy configuration. This is not a deployment or updated release manifest.

The existing grant owner launches `node participant.ts --trusted-local-sfu` with an empty environment. See `extensions/pi-matrix/voice-participant.ts` for generation-bound join, ready, listen, cue, microphone and acknowledged playback messages. Only this participant receives the Matrix media join.

After admission and participant verification the owner starts `node provider.ts` once per call. The synchronous private `readApiKey()` supplies only `GEMINI_API_KEY` to this provider process. No inherited environment, settings, secret argv or logging. A missing or empty key fails closed.

## Provider JSONL

UTF-8, one flushed object per line. No diagnostics on stdout. PCM is canonical base64 mono signed 16-bit little-endian.

- Provider → owner: `{"type":"ready"}` once within 12 seconds, before microphone admission. The participant plays its ready cue.
- Owner → provider: `{"type":"start","turn":1}`, then `{"type":"mic","turn":1,"pcm":"…"}` (16 kHz, 640 bytes per frame), then `{"type":"end","turn":1}`. Local speech detection supplies boundaries and pre-roll. Turn numbers increase within the call.
- Provider → owner after end: `{"type":"audio","turn":1,"pcm":"…"}` (24 kHz, 2–48000 bytes per chunk), then `{"type":"complete","turn":1}` within 30 seconds. The provider requires at least 4800 bytes for a complete reply. The bridge converts to 48 kHz, pads the final 20 ms frame and waits for local playout. `{"type":"error","turn":1}` fails an active turn.
- On interruption, `{"type":"interrupt","turn":1}` precedes the next start. The bridge invalidates queued output immediately, serializes clear after any in-flight command and ignores retired turns. The provider replaces its WebSocket to isolate untagged late audio. **This loses provider conversation history on interruption**, not Pi text or the authenticated call. During setup the bridge caps pending stdin at 64 KiB; overflow stops the call and reports a media failure rather than dropping frames silently.
- On hangup or authority loss: `{"type":"shutdown"}` then EOF. Exit zero within 3 seconds. Forced termination leaves teardown unconfirmed and prevents lease reuse.

## Offline checks

Run `node --test tests/matrix-live-offline.ts` for synthetic authenticated subprocesses. Run `node tests/matrix-provider-offline.ts /absolute/path/to/provider.ts` for the trusted provider's `runProvider` entry point with fake sockets and a dummy key. Neither requires an SFU or provider account.
