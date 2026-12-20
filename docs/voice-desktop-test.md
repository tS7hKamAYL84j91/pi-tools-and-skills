# Desktop voice — turn-based acceptance checkpoint

**Not activated.** Use only after explicit approval to load this build and use
Jim's devices, the existing verified SSH route, speech bundle and Pi model.
Do not run a second writer on a live Pi session. No Matrix identity is involved.
A new disposable Pi proves the lab setup only, not recall in Jim's conversation.

## RDP dictation and one spoken reply

**Smallest test when Linux Voice dictation already works.** Keep the existing
RDP connection and Pi editor. No microphone code, SSH, STT model or separate Pi
session is required. After operator approval, use an owner-only extension binding
in the intended Pi's existing trusted extension scope. Do not install it globally
or start a second writer. Pin a reviewed build, not a moving working tree.
Replace paths, the approved originating session ID and both serials (zeros reject):

```ts
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { installSpeakNext } from "/absolute/repo/extensions/pi-voice/index.ts";

export default function (pi: ExtensionAPI) {
  installSpeakNext(pi, {
    sessionId: "approved-originating-session-id",
    piper: "/absolute/venv/bin/piper", model: "/absolute/voice.onnx",
    sinkSerial: 0, playbackSerial: 0,
  });
}
```

Use fresh, operator-verified PipeWire **object serials** for the `auto_null`
sink and intended GNOME RDP playback input stream, not graph IDs or a default
target. Require active FL and FR monitor links and no extra route. The voice
must be 22,050 Hz mono S16LE. This binding is not registered by default.
A Pi reload affects all extensions. After a separately approved reload of the idle originating session:

1. Enter `/speak-next` in Pi. Within two minutes dictate **Reply only with
   "amber seven"** into the existing editor, check the text and press Enter.
2. Listen on the RDP client. Expect one answer, no second prompt or extra
   reasoning request. The next turn is silent unless explicitly armed again.
3. `/speak-next stop` cancels the arm, synthesis or output, not the Pi task.
   Navigation, replacement, a new input, tool activity, custom/background
   messages, abort and ambiguous branches disarm it. Only a plain interactive
   response of at most 2,000 characters is eligible. Dictation looks like
   ordinary keyboard input; the extension cannot distinguish the two.

The output guard reads the local graph only for an eligible answer. It checks
again after synthesis and polls during playback. It requests no initial
fallback, reconnection, movement or default-target following, and never retries
on another sink. Before activation verify that the installed
[WirePlumber policy](https://pipewire.pages.freedesktop.org/wireplumber/policies/linking.html)
honours these properties, especially `node.dont-fallback` if the sink disappears
between the last check and attachment. Polling alone cannot ensure privacy. Use a harmless phrase and a private
desktop. If the audio graph changes, verify new serials before reactivation.
Remove the binding and reload only with approval. Offline checks use
`npm test -- --maxWorkers=1 tests/shared/voice-speak-next.test.ts` (mocked
Piper and PipeWire, no live graph or hardware).

## SSH desktop preflight

- Spark: Linux, existing Pi checkout with its normal dependencies, Python 3 and
  a trusted local engine directory (see below). Choose the **originating** Pi
  conversation; a reviewed prompt uses its existing model and normal permissions,
  so transcript inference may be remote. No cloud audio is required.
- Desktop: little-endian Python 3.10+, `sounddevice` and PortAudio in the selected
  interpreter, working default mono microphone at 16 kHz and speaker at 22.05 kHz.
  Use headphones. The desktop needs a reviewed copy of `scripts/voice-desktop.py`.
- An already approved desktop → Spark SSH alias with known host key and working
  noninteractive login. The helper requests no PTY, forwarding or listener. Do
  not provision a new route or relax SSH verification to make the test pass.
  If these prerequisites are absent, stop and report which is missing.

## Engine directory on Spark

`--voice-dir /absolute/owner/speech` looks for `whisper-cli`, `model.bin`,
`piper`, `voice.onnx` and `voice.onnx.json`. Pi runs them without an inherited
shell environment. For an approved Vosk bundle instead of whisper.cpp,
`model.bin` must resolve to the **Vosk model directory** and `whisper-cli` can
be an owner-provisioned executable wrapper with this body (replace both paths):

```sh
#!/bin/sh
exec /absolute/venv/bin/python -I -B /absolute/repo/scripts/voice-vosk.py "$@"
```

The shim passes the 16 kHz WAV payload to the installed Vosk recogniser.
Piper must support `--output_raw` and the matching ONNX voice must emit
22,050 Hz mono S16LE. Keep the bundle independent of any Matrix process or
credentials. No bundle, symlinks, installation or model downloads are performed
by this repo. Installed package metadata is not proof of usable inference.

## Test in two terminals (after approval)

1. On Spark, the intended Pi session must have the opt-in extension and engine
   directory loaded. Example **lab launch only**, from the repo:

   ```sh
   pi -e ./extensions/pi-voice/index.ts --voice-dir /absolute/owner/speech
   ```

   For an existing active Pi without the extension, coordinate a safe activation
   first. Never reuse the session file concurrently or load two copies.
2. On the **desktop**, run the following, replacing `spark` with the approved
   alias and the final argument with the absolute path **on Spark**:

   ```sh
   python3 -I -B scripts/voice-desktop.py spark /absolute/repo/scripts/voice-stdio.py
   ```

   Authorise the default devices locally. This starts only the single-use SSH
   stdio helper. The helper creates a private temporary directory with two FIFOs
   and prints a `/tmp/pi-voice-…` directory. For this legacy Pi path only, use
   `/voice connect <directory>`; the standalone app takes the directory directly. Audio is not spooled.
3. In the intended Pi terminal, enter that exact command within 120 seconds.
   Compare the path before confirming. Run `/voice status`; require **Desktop
   connected**. Do not proceed if disconnected or idle: a plain unlinked
   `/voice` uses host ALSA, which may be Spark's dummy device.
4. Run `/voice thread`, confirm capture and wait for the desktop recording
   notice. Say “Remember the colour amber for this test.” Enter `/voice finish`
   in Pi to end the recording (15-second maximum). Review the displayed
   transcript; decline anything wrong. Confirm the harmless prompt and verify
   an intelligible spoken response on that same desktop, not Spark.
5. Repeat `/voice thread` and `/voice finish` with “Which colour did I ask you
   to remember?” Require **amber**, the same session branch, and no new Pi
   session. A synthetic model or a transcript alone is not audible acceptance.
6. Start another recording and use `/voice stop` before finishing. Check that
   capture stops, no new prompt is submitted and the helper exits. Reconnect
   with a fresh helper after stop, navigation, EOF or device failure. Stopping
   voice never cancels a Pi task already submitted. Ctrl-C at the desktop is
   the local cutoff if the link fails.

## Offline verification

```sh
python3 -B tests/voice_vosk_test.py
python3 -B tests/voice_stdio_test.py
npm test -- --maxWorkers=1 tests/shared/voice-desktop.test.ts tests/shared/voice-bearers.test.ts tests/shared/voice-manager.test.ts
```

The fixture replaces SSH and hardware, exercises the actual endpoint and FIFO
relay, and uses an in-memory Pi branch with synthetic speech and replies. It does
not prove SSH access, physical latency, model quality or real hardware behaviour.
