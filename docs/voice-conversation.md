# Voice conversation on Spark

## Standalone Spark application — offline milestone

For the **reviewed originating-session test**, see the [Mac Ghostty runbook](voice-mac-ghostty.md).
The [opt-in Pi binding](../extensions/pi-voice/reviewed.ts) calls the same
[application core](../lib/voice-app.ts); the standalone CLI is independent.
Manual fallback only:
`--reviewed` shows a quoted transcript in the Spark terminal. Only a human can
transfer it to the original Pi, then enter a coded plain-text reply. This mode
never submits to Pi. Neither it nor local read-back is activated by default.

From the checkout on Linux with Node 22.19+ and Python 3.10+:

```sh
node voice-app/index.ts --demo
node --test --test-concurrency=1 tests/voice-app.test.mjs
python3 -IB tests/voice_app_test.py  # Python 3.11+; synthetic terminal, stub engines
```

The [entry point](../voice-app/index.ts) owns one desktop connection, turn
timing, recognition, reasoning dispatch, synthesis, interruption and playback.
The demo uses the real FIFO relay and desktop framing with simulated devices,
SSH, speech engines and a substitute reasoning adapter. It checks two turns,
a pause and resume, an interrupted first reply with acknowledged flush, a full
second reply and clean shutdown. No Pi, Matrix, network, model or real audio
is needed. The answers and waveforms are synthetic: this does not prove model
recall, audible latency or delivery-gated memory.

### Isolated hands-free Pi backend (offline verification only)

This is **not the originating conversation**. The standalone app creates one
in-memory `createAgentSession` from the installed Pi coding-agent SDK after
`LISTEN`. It does not boot a TUI, use the normal session, write history or
load tools, project files, extensions, skills, MCP or stored credentials.
The custom provider sees a fixed speech prompt and up to three delivered
exchanges plus the latest utterance. Superseded turns are removed from active
context before the next request. Disconnect disposes the SDK session.

For reproducible offline checks use the Node installation that also owns the
npm-global Pi package (tested with Node 25.8 and Pi 1.10). No server is needed:

```sh
node --test --test-concurrency=1 tests/voice-pi-local.test.mjs
python3 -IB tests/voice_app_test.py LocalReadback.test_isolated_pi_color_correction_without_per_turn_input
```

For a separately prepared **synthetic** desktop, the deterministic entry is
`env -i PATH="$PATH" HOME=/nonexistent PI_OFFLINE=1 node tests/voice-pi-fixture.mjs <bundle> <desktop-dir>`.
It replaces HTTP before loading Pi. Say “my favorite color is blue”, “actually
my favorite color is green”, then “what is my favorite color”. The last answer
depends on Pi's prior messages. The app never selects this test provider as a
fallback. Neither this fixture nor the reviewed TUI establishes model latency.

**Do not run live inference without separate approval.** The production form
uses the same clean environment and `node voice-app/index.ts --pi-local <bundle> <desktop-dir>`.
Only `http://127.0.0.1:11434/api/chat` and `gemma4-e4b-ct-local:latest` are
accepted. No redirects, alternative provider or cloud fallback. Requests ask
for CPU only (`num_gpu: 0`, four threads), 2,048 context, 48 predicted tokens,
10-second keep-alive. These are requested settings, not proof of residency or
execution. Verify model identity, service trust and actual resource use before
acceptance. The local service's own logging policy is separate from Pi memory.

### Local read-back (separate activation approval required)

The non-demo launch is `node voice-app/index.ts --local-readback <absolute-engine-dir> <desktop-dir>`.
Use only with an independently approved [engine bundle and desktop helper](voice-desktop-test.md#engine-directory-on-spark).
The existing helper still prints a Pi connection hint: give its fresh private
`/tmp/pi-voice-…` directory to **one** owner, the app instead of Pi. Verify both
paths, trust the bundle, its parents, symlink targets and exec-only wrappers, and use
headphones in private. File owner and write-mode checks are not a sandbox.
Type `LISTEN` in the terminal to permit capture. Ctrl-C stops the call.
There is no automatic launch, alternate microphone or default speaker.

Local mode passes framed speech to the Whisper-compatible CLI (or the Vosk
wrapper), then the recognized words to Piper and plays them back to the same
desktop. It never dispatches a command or asks a language model. The offline
test uses the actual launcher, adapters and FIFO with stand-in binaries;
real speech recognition, audio devices and the SSH link remain untested.

```text
Desktop PCM ↔ Spark voice app ↔ VoiceSpeech (STT/TTS)
                    └─────────↔ VoiceReasoning (substitute or reviewed Pi bridge)
```

`startVoiceApp(directory, { speech, reasoning, current, signal })` accepts an
already approved endpoint and call-scoped adapters. `stop()` cancels the call;
`isIdle()` is true after release and outstanding work settle. Use `signal` for
instant revocation during silence or playback; `current()` only checks turn
boundaries. The optional
[`reviewedVoiceBridge(pi)`](../extensions/pi-voice/thread.ts) registers once in
the originating Pi. Its returned factory takes the original `ctx` and supplies
`reasoning`, `current` and a route cancellation signal. Each transcript still
requires review; no harness changes. An owner wrapper can explicitly call
`installReviewedVoice(pi, { sessionId, bundle })` to register
`/desktop-voice <directory>` and `/desktop-voice stop` in process.
It requires the exact pinned trusted TUI and separate endpoint and turn consent.
The entry is not loaded by default. While Pi works, interruption cancels
delivery, not the submitted task. The app checks the in-progress branch against
the original leaf and tagged prompt, waits for that exact settlement, then
offers the latest complete correction for fresh review. Synthesis is cancellable;
interrupted playback waits for the desktop flush acknowledgement. Stop, abort,
navigation, ambiguous settlement and the 120-second settlement deadline still
end the call. A simulated Pi tested the contract, **not**
a resident session. Still missing: approved deployment in the intended Pi,
real device/latency tests and
same-session recall against that Pi. No live activation is implied.

### SDK choice

- [LiveKit Agents for Node.js](https://github.com/livekit/agents-js/blob/main/agents/src/voice/agent_session.ts)
  is the closest SDK alternative. `@livekit/agents` accepts optional room,
  STT/TTS and interruptible speech. Its [AudioOutput](https://github.com/livekit/agents-js/blob/main/agents/src/voice/io.ts)
  supports `clearBuffer()` and playback-finished events. The Node 22+ runtime
  fits Spark and the RTC FFI package publishes a Linux ARM64 GNU binary;
  neither installation nor ABI compatibility was tested. We'd still need
  custom input/output, local CLI wrappers and reviewed Pi reasoning, and must
  translate clearing into a matching remote flush before acknowledging stop.
  Reconsider it first for room integration or SDK turn handling.
- [Python LiveKit Agents AgentSession](https://github.com/livekit/agents/blob/main/livekit-agents/livekit/agents/voice/agent_session.py)
  can run without a room with custom [audio I/O](https://github.com/livekit/agents/blob/main/livekit-agents/livekit/agents/voice/io.py).
  It has interruption and false-interruption handling. A custom output must
  still translate buffer clearing and playback completion to our remote
  flush acknowledgements. Local engines and reviewed Pi need adapters.
- [Pipecat](https://github.com/pipecat-ai/pipecat/blob/main/src/pipecat/transports/base_output.py)
  supports room-free frame pipelines, VAD, chunking and interruption frames.
  Queue cancellation alone cannot flush audio already sent to the desktop.
  It would need custom transport, local engine and Pi processors.
- **Reuse the existing manager** for this milestone. Its PCM ports and desktop
  credit/flush protocol already work on this aarch64 Spark host. Neither
  Python stack's native dependencies or accelerator support was tested here.
  Revisit LiveKit if room transport or richer turn prediction becomes a
  requirement; do not run a second turn manager alongside it.

## Existing Pi-hosted checkpoints

The [reviewed desktop test](voice-desktop-test.md) and opt-in tool-free lab
below are older Pi-hosted paths, not prerequisites for the app. MatrixRTC
remains independent. See the [matched comparison plan](voice-comparison.md)
for local, split API, OpenAI Realtime and Google Gemini Live trials. Neither
cloud service is activated.

[`createVoiceManager`](../lib/voice.ts) owns an exclusive lease, increasing turn
IDs, latest-turn queue, cancellation and delivery. The `VoiceReasoning` port
awaits delivery before remembering isolated answers. Disconnect cancels work;
release and outstanding work must both settle before reuse. Neither Pi types
nor Matrix identities are in the coordinator.

[`bindPiVoice`](../extensions/pi-voice/lib/session.ts) supplies lifecycle, trust,
model/engine checks and the call-scoped reasoning adapter. `/voice thread`
reviews each input before normal Pi submission. `/voice` and Matrix use
isolated, tool-free reasoning, **not** the originating conversation. Matrix
retains its own authentication, lease, permissions and `pcm-v1` whole-turn
protocol. Recorded `m.audio` is an ordinary attachment. No duplex Matrix
transport is implemented.

## Desktop duplex lab

Only after separate activation approval, use the [same setup](voice-desktop-test.md)
with a disposable, already tool-free lab Pi, e.g. from this checkout:

```sh
pi --no-tools --no-mcp --no-extensions -e ./extensions/pi-voice/index.ts \
  --voice-dir /absolute/owner/speech --voice-talk-lab
```

Connect the reviewed helper as in the checkpoint. Require `/voice status` to
show **Desktop connected**. Run `/voice talk` and confirm once. Say two short
phrases with natural pauses; try a short acknowledgement and then a sustained
interruption during playback. `/voice status` reports timing counters;
`/voice stop` disconnects. Stop before switching devices. All nearby speech
can be captured and submitted to the selected model; use a private space and
headphones. This mode does not enable a new model, contact a remote speech
provider by default or alter the tool set. No Matrix connection is required.

- **Capture:** one desktop mic stream, 20 ms mono S16LE frames at 16 kHz,
  maximum 30 minutes. The [detector](../lib/voice-activity.ts) uses local RMS
  against a noise floor and 120 ms pre-roll; it rejects isolated clicks. A
  540 ms silence ends a normal phrase; short or previously paused phrases
  get 840 ms. Input is capped at 15 seconds per utterance. These are
  heuristics, not semantic turn detection.
- **Playback:** the Spark adapter streams 40 ms PCM chunks with four outstanding
  credits. TTS currently returns a complete utterance **before** that streaming
  starts. Progress releases credits. Last completion follows output drain. The
  desktop, not Spark's default sink, renders the sound.
- **Echo:** compare mic samples with a short rate-matched playback history.
  Suppress highly correlated delayed/scaled copies. This is not acoustic echo
  cancellation and has not been calibrated for a room or hardware clock drift.
- **Interruption:** after two voiced frames during output, suspend new credits
  and drain/pause at the desktop. A brief acknowledgement followed by quiet
  resumes from the next chunk. Fourteen voiced frames (280 ms) instead start
  a new generation: abort stale STT/TTS or delivery, discard old buffers and
  wait for the matching flush. A missing flush closes the link after 1.5 s.
  Interruption never aborts the underlying Pi run or its tools.

## Why tool-enabled hands-free is still gated

The lab submits a labelled, untrusted custom message to the same Pi session
only when idle with no pending messages and no active tools. It never sends a
slash command or an automatic user prompt. It checks the originating branch,
route and exact message before speaking a settled reply. Tool calls are denied
while that speech turn is pending, including after mic stop. If submission fails
without a settlement event, the denial remains until settlement or shutdown;
do not repurpose the lab as a tool-enabled session. Navigation or
replacement cancels audio instead of rerouting it.

The installed Pi API's `before_agent_start` selected tools affect the live
loadout, not just one request. `tool_call` alone cannot sandbox earlier
extension callbacks, deferred side effects, steering or queued continuations.
`sendMessage` can steer a busy run; the lab refuses busy/queued submission.
Do **not** temporarily disable and restore tools as a substitute. For Jim's
normal tool-enabled conversation retain explicit review. The standalone app does not change the Pi harness or treat unreviewed
speech as authority. An alternate reasoning session is not the originating Pi.

## Reproducible evidence

```sh
VOICE_TEST_METRICS=1 npm test -- --maxWorkers=1 tests/shared/voice-desktop.test.ts tests/shared/voice-activity.test.ts
```

Five serial synthetic two-turn runs (fake recognition, model, synthesis and
devices; real local pipe framing) gave the following **fixture** milliseconds.
Nearest-rank p95 equals the maximum at this sample size.

| Interval | p50 | p95 |
| --- | ---: | ---: |
| Last voiced frame → first output write acknowledgement, including hangover | 890 | 891 |
| Estimated speech onset → endpoint pause acknowledgement | 42 | 79 |
| Spark flush request → matching endpoint acknowledgement | 1 | 1 |

The first two intervals use desktop monotonic timestamps; flush uses Spark's
clock. These are not measured speaker silence or user-perceived latency. The
fixture sleeps 20 ms per mic frame and 40 ms per write. Real acceptance needs
an approved desktop, physical loopback, time to first audible sample and last
stale audible sample, false-interruption and echo counts, and a same-session
recall check. Measure cold and warm engines separately. Call-scoped reuse may
reduce startup costs but cannot fix a recogniser running slower than real time;
measure recognition wall time divided by speech duration on the target host.
