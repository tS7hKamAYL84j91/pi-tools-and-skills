# Pi Voice

Voice is optional. Loading this package does not open a microphone, join a call,
install engines, download models or change Pi's model. The desktop needs no
Matrix SDK, account or server. The normal Matrix extension handles text and
attachments without Voice.

If Linux Voice already enters text in Pi over Remote Desktop, use the
[output-only RDP checkpoint](../../docs/voice-desktop-test.md#rdp-dictation-and-one-spoken-reply).
It needs neither this extension's microphone nor an SSH helper.

For a different workstation, start with the [desktop SSH stdio checkpoint](../../docs/voice-desktop-test.md).
It requires an existing verified SSH route, not Matrix or a new listener. Connect and
check status before recording; the unlinked default addresses the host.

## Desktop (Linux, push to talk)

Use a trusted interactive Pi session and an operator-owned absolute directory
outside the project. Supply `whisper-cli` (whisper.cpp with WAV stdin support),
`model.bin`, `piper` (CLI supporting `--output_raw`), `voice.onnx` and its
`voice.onnx.json` for mono 22,050 Hz output. Use executables that run without
inherited environment or a project working directory. ALSA `arecord` and
`aplay` must be installed under `/usr/bin` and have a usable default device.
Nothing here provisions them or grants device access.

```sh
pi -e ./extensions/pi-voice/index.ts --voice-dir /absolute/owner/speech
```

- `/voice` asks before opening the first turn. Speak after the recording notice.
  End a turn with `/voice finish` (15-second safety limit). Very
  quiet input is ignored. Issue `/voice` again after capture to interrupt a
  pending answer or playback and ask the next question.
- `/voice thread` records one **reviewed** turn in the current conversation (below).
- `/voice status` reports local state. `/voice stop` cancels the desktop call,
  including recording, and forgets its history. It cannot stop a Matrix call.
- Shutdown, session replacement or model selection cancels the call. A changed
  model route requires fresh desktop consent. One owner accepts one bearer at
  a time and waits for resource release and pending work to settle.

STT and TTS run locally by default. **Transcripts go to the selected Pi model**, which may
be remote and incur usage charges. Use an approved route. The default `/voice` and Matrix paths use Pi's
model registry with no tools, regular chat history or approval rights. It keeps
at most two short exchanges in memory per call. No audio or transcript files are
written by this extension. Providers and external engines have their own policies.

## Reviewed desktop turn

In an idle trusted desktop Pi, run `/voice thread` with no call open. Confirm
capture, then **review the exact transcript**. Only your second confirmation
submits it as a tagged normal Pi prompt. The prompt and answer become part of
the current session history. Its ordinary tools, input handlers and approval
rules apply; no prompt-template or slash-command expansion is requested.
There is no second model request. Do not opt in if people nearby should not
hear the answer. This mode is unavailable for pinned launchers and Matrix.

Only the final text response to that tagged prompt on its originating branch
is eligible for playback. Intervening prompts, ambiguous replies, errors, aborts,
replies over 2,000 characters and a two-minute wait leave the answer on screen.
Navigation, replacement and `/voice stop` cancel capture or speech, not an
already submitted Pi task. Use Pi's normal controls to interrupt that task.

This follows the owner, handoff, delivery and media separation in the
[Codex voice reference](https://github.com/openai/codex/tree/ad29dc197acc3e38c27f01969b6826214825e188/codex-rs).
Unlike Codex's background thread owner, this extension has no handle to address
an inactive Pi session: it cancels instead of forwarding to the selected branch.

## Independent speech stages on Spark

Run the voice owner beside Pi. The existing `--voice-dir` and `localSpeech(dir)`
still use Whisper and Piper; nothing automatically looks for an API. A trusted
launcher may instead pass `selectSpeech(...)` as `speech` to
`installVoiceExtension`. For example, this composes loopback recognition and
explicitly approved remote synthesis. The adapters below are supplied by the
launcher, not a built-in HTTP client.

```ts
import { localSpeech, selectSpeech } from "./extensions/pi-voice/index.js";

const speech = selectSpeech({
  local: localSpeech(approvedDir), // Used only for omitted stages.
  stt: {
    approved: { endpoint: "http://127.0.0.1:8080/stt", model: "listen" },
    request: transcribeAtPin,
  },
  tts: {
    approved: { endpoint: "https://speech.example.invalid/tts", model: "speak", allowRemote: true },
    request: synthesizeAtPin,
  },
});
```

- Omit either stage to use that local engine. Omit `local` only when both API
  stages are provided. Every API needs its own exact canonical URL and model.
  Only literal `127.0.0.1` and `[::1]` allow HTTP; other hosts require HTTPS
  **and** `allowRemote: true` on that stage. No URL credentials, query or fragment.
- Each adapter gets a frozen `{ endpoint, model }`, one input, and an abort
  signal. After the local silence gate, STT receives mono 16 kHz signed 16-bit
  LE PCM and returns a transcript.
  TTS receives just the reply text and returns mono 22.05 kHz signed 16-bit LE
  PCM. A remote STT receives audio **before transcript review**; remote TTS can
  receive ordinary Pi replies in reviewed thread mode. The capture prompt
  identifies the selected destinations. No Pi credentials or history are passed.
- Bind once per trusted owner. Pins apply to **all** its PCM bearers, not to
  recorded notes or the legacy transcript child. Only share a selection with
  Matrix if explicitly authorised for that traffic. Changes invalidate the
  selection; recreate it deliberately. Missing pins and errors never switch
  providers. An adapter must enforce the exact route and model, reject redirects,
  honour cancellation, bound responses and keep authentication out of settings
  and logs. The selector cannot verify an adapter's network behaviour.
- This does not change Pi reasoning or choose an audio device. On Spark,
  `desktopAudio` addresses Spark's ALSA devices, not a remote workstation.
  To hear speech on the workstation, use the separately authorised SSH desktop
  adapter. The selector opens no connection.

## One owner, two bearers

A trusted launcher can compose the public entry points instead of loading either
default entry point twice. `sessionFor` below is the launcher's existing trusted
Matrix session provider, not a setting populated by messages or a public tool.

```ts
import { installVoiceExtension, desktopAudio, localSpeech } from "./extensions/pi-voice/index.js";
import { installMatrixExtension } from "./extensions/pi-matrix/index.js";

const owner = installVoiceExtension(pi, {
  speech: localSpeech(approvedDir), desktop: desktopAudio, modelPin: approvedModelPin,
});
installMatrixExtension(pi, {
  enabled: true, owner,
  getSession(cwd) {
    const session = sessionFor(cwd);
    if (!session) return;
    return { ...session, launch: { ...session.launch, audio: "pcm-v1" } };
  },
});
```

Omit `desktop` for remote-only use. `pi-matrix` authenticates the device, room,
caller and media peer and owns joins, revocation and leave. Only admitted audio
and turn IDs cross into the [shared turn manager](../../lib/voice.ts). It owns
the lease, turn queue, interruption and playback delivery. Pi Voice supplies
speech engines, Pi lifecycle and the reasoning port. The optional [Matrix bearer](../pi-matrix/README.md#incoming-matrixrtc-rings-offline-pilot)
requires a separately supplied compatible media child and broker. The old
transcript child is not a PCM child. No live deployment is enabled by this example.

## What this does NOT do

The normal commands are turn-based. The separate [desktop duplex lab](../../docs/voice-conversation.md)
requires an explicit flag, a linked workstation, a tool-free Pi and confirmation.
It streams PCM playback after synthesis, not token-by-token TTS. Correlation
filtering is not acoustic echo cancellation. Use headphones; check the exact binaries, model
licences and audio devices on the target machine. Do not load another `/voice`
extension alongside it. Remote-only hosts need configured speech stages but no ALSA
capture or playback device.

The offline fixtures verify routing and cancellation, not audible playback.
Before any separately approved deployment, verify a real desktop question and
reply, silence and interruption without self-triggering or a stale history entry.
For Matrix require intelligible audio in both directions with the intended peer,
interruption, child release and acknowledged leave while ordinary messages and
attachments still work. A successful ring or room join alone is insufficient.

Offline checks from the repository root:

```sh
npm test -- --maxWorkers=1 tests/shared/voice-activity.test.ts tests/shared/voice-desktop.test.ts tests/shared/voice-manager.test.ts tests/shared/voice-bearers.test.ts tests/shared/pi-voice-answer.test.ts extensions/pi-matrix/tests/voice-host.test.ts
node scripts/check-package-imports.mjs extensions/pi-voice
```
