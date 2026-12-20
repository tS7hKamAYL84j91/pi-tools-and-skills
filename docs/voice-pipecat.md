# Reviewed Pi + Pipecat migration: offline checkpoint

**No cutover.** These are separate offline paths. Never attach both pipelines to a microphone. There is no new service, browser deployment, live grant, Matrix change, operator relay or replacement session. Pi remains the only owner of reasoning, tools, approvals and durable history. No LiveKit Agents manager is involved.

## Reproduce on Spark

Run from the checkout with the previously prepared CPU-only Python 3.12 ARM64 environment in `.pi/fusion/voice-compare/pipecat/scratch/.venv` ([version snapshot](../voice-app/pipecat-requirements.txt)), installed Pi 1.10, Node 25.8, `pexpect`, and the separately trusted local speech bundle. No fetching or provisioning is part of these checks.

```sh
env -i PATH="$PATH" node --test --test-concurrency=1 tests/voice-turn-port.test.mjs tests/voice-desktop-client.test.mjs tests/voice-app.test.mjs
env -i PATH="$PATH" python3 -IB tests/voice_framework_tui.py /home/jim/.local/share/gravitas-desktop-test/engines
```

The [TUI driver](../tests/voice_framework_tui.py) creates a private temporary profile inside this checkout. Its explicit [fixture extension](../tests/voice-framework-fixture.mjs) refuses normal profiles, uses Pi's faux provider, no tools, no MCP or other extensions and no live provider. The driver confirms only that synthetic endpoint and three synthetic turns. It never drives a resident Pi. No transcript or audio is needed in the report.

## 1. Pi boundary

[`reviewedTurnPort`](../extensions/pi-voice/turn-port.ts) is registered once by a trusted owner. The owner supplies the pinned TUI session, authenticated route, revocation signal and endpoint consent. A call has its own random ID, originating leaf and increasing turn numbers. A transcript cannot authorize itself. The [existing Pi bridge](../extensions/pi-voice/thread.ts) rechecks origin, trust, model, branch, idle and queued state before and after review; only an exact settled match yields an approved text reply. A matching delivery receipt is accepted once. Interruption cancels speech, not submitted work. A superseding correction waits for the original settlement, then needs its own approval. Stop, revocation or navigation invalidates the call. Synthetic test admission is a private child pipe, **not** a real LiveKit authentication scheme.

**Policy input for later design, not activation:** Jim's Dec 20 direction via Gravitas is to treat intentional speech from his authenticated voice call like his authenticated Matrix input, including normal action requests. Preserve verified caller identity, route and call continuity; distinguish his speech from playback, echo and bystanders. Normal action-specific approval gates still apply. A transcript, room membership or an audio track alone is not proof of authority. This checkpoint retains per-turn review and does not enable automatic submission. A disposable Pi proves the adapter, not continuity with the resident session. The isolated `--pi-local` comparison is not a substitute.

## 2. Framework path

[`voice_pipeline`](../voice-app/pipecat_voice.py) uses Pipecat 1.4.0 PipelineWorker, Silero VAD, UserTurnController and Smart Turn 3.2 on CPU. Pipecat interruption frames cancel queued stage work. Stages carry turn numbers; stale outputs cannot resume. The [local speech adapter](../voice-app/pipecat_local.py) invokes trusted exec-only Whisper-compatible Vosk and Piper binaries with bounded pipes. The input is mono 16 kHz S16LE; output is 22.05 kHz with 40 ms writes after whole-utterance synthesis. The offline harness suppresses the unused NLTK tokenizer download and denies network connections. The piped fixture is not a replacement for a production transport.

The [synthetic renderer](../tests/voice_framework.py) supersedes a deliberately delayed first Pi response, interrupts actual second-turn Piper PCM after playback starts and checks that no old writes occur after clear. The third reply must recall the corrected color on the same Pi branch and decode as green through Vosk. In one run the second reply wrote 440 ms of PCM; clear arrived 293 ms after starting the next synthetic input. Those are **not** hardware silence measurements.

The 450 ms VAD stop setting is provisional. On two unseen eSpeak voices both clean clips stayed intact. The Pipecat controller split **4/6** internal pauses (both 620 ms and the female voice at 960/1260 ms); staged Mac detector `a5bb2236…` split **6/6**. Separate re-spliced Piper 650/950/1250 ms pauses stayed intact in Pipecat but all split on the staged detector. Both retained a 0.35-gain clean phrase. No tuning on the holdout. Results in `.pi/fusion/voice-heldout/{pipecat,staged}`. Echo-only false starts remain possible: VAD and endpoint detection are not AEC.

## 3. Desktop client boundary — not live-ready

[`createDesktopVoiceClient`](../voice-app/desktop-client.mjs) takes an owner-injected `livekit-client` SDK, HTTPS origin, pinned WSS address, expected room/peer, trusted short-lived audio-only grant callback, and renderer. The grant issuer must validate identity, room, expiry, limited microphone publication and narrow subscription rights independently. The client has no issuer or credentials. It requests a selected microphone with AEC, disables auto-subscription, and requires an exact remote publication. `mute()`, `mute(false)` and `stop()` apply to that capture only. Connection never implies a reply. Each `play(piTurnId, trackSid)` requires the owner grant's synchronous `authorized(piTurnId, trackSid)` check, an increasing ID (gaps for withheld turns), and a new publication and track from the approved peer. `complete(piTurnId)` awaits renderer drain before releasing the publication; interrupt instead unsubscribes and clears buffered samples. Cleanup has a 1.5-second deadline and `stop()` reports false on unconfirmed cleanup. Never infer a fresh turn from a delayed subscription event.

Only SDK declarations and synthetic tests are available. Missing: dedicated private LiveKit access and issuer, secure origin, authenticated turn-to-publication mapping, browser renderer with measured buffer cutoff, actual mic/speaker and AEC tests, and a verified reconnect/renewal design. The 600-second grant ceiling includes startup and cannot establish ten uninterrupted minutes. Untrusted reconnects stop the client. Matrix credentials and SFU are not presumed usable. A hardware test, hands-free authorization boundary and separate rollback review are required before replacing any existing route.
