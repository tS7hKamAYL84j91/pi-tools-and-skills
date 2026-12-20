# Mac Ghostty → Spark → original Pi: reviewed voice test

**Not activated.** Get explicit approval for this build, the verified SSH route,
Mac devices, trusted engine bundle and originating Pi before the live steps.
Use headphones in private. The Mac streams nearby speech to Spark. Transcripts
and pasted replies appear in terminal scrollback; avoid secrets and recording.
Use the opt-in binding in that exact Pi. No Matrix, second Pi writer or
harness change is needed. Manual copy is a fallback, not acceptance.

## Offline evidence on Spark

From `/home/jim/git/pi-tools-and-skills` with Python 3.11+, Node 22.19+:

```sh
node --test --test-concurrency=1 tests/voice-app.test.mjs
python3 -IB tests/voice_app_test.py -v
python3 -IB tests/voice_app_test.py --real-engines /home/jim/.local/share/gravitas-desktop-test/engines RealSpeech -v
```

The Node check uses a simulated Pi. The final check needs the trusted private bundle and `gst-launch-1.0`.
Piper creates a known phrase in memory. GStreamer resamples it to 16 kHz. The
actual desktop helper runs with simulated devices and local pipes instead of
SSH. The reviewed app must recognize the phrase via Vosk twice, accept two
distinct coded responses from a simulated terminal, return Piper audio to that
endpoint and exit cleanly. This is not a test of model recall, Mac audio or SSH.

## Preflight after approval

1. Keep the **original Pi conversation** open. An approved private wrapper must
   register [installReviewedVoice](../extensions/pi-voice/reviewed.ts) once
   with the verified session ID and trusted bundle. Check for `/desktop-voice`
   in that TUI before using devices. If absent, stop. Do not reload, start a
   second writer or substitute a different session.
2. On the Mac, choose the existing approved SSH alias. Check the host, port,
   username and pinned **host key fingerprint** against the independently
   trusted record before connecting. Use the already verified known-hosts
   entry; stop on missing or changed pins. Do not use `accept-new`, `ssh-keyscan`
   as trust, or provision a new route. Require non-interactive authentication
   and no forwarding or unreviewed proxy/local commands. In the Mac shell:

   ```sh
   spark=APPROVED_ALIAS  # replace before use
   opts=(-oBatchMode=yes -oStrictHostKeyChecking=yes -oClearAllForwardings=yes -oForwardAgent=no -oForwardX11=no -oPermitLocalCommand=no)
   ssh -T "${opts[@]}" "$spark" 'python3 --version; node --version'
   ```

   If the noninteractive shell lacks Node, verify Node separately in the
   interactive Spark pane. Only Python is needed by the SSH relay.
3. On the Mac use a trusted Python 3.10+ interpreter (e.g. the absolute path to
   an approved venv's Python). `-I` excludes user-site packages. Allow Ghostty
   microphone access in macOS **Privacy & Security → Microphone**. Verify the
   intended default mic and headphone output; stop if formats are unsupported:

   ```sh
   python3 -I -B - <<'PY'
   import sys, sounddevice as sd
   assert sys.version_info >= (3, 10) and sys.byteorder == 'little'
   print(sd.get_portaudio_version())
   sd.check_input_settings(channels=1, dtype='int16', samplerate=16000)
   sd.check_output_settings(channels=1, dtype='int16', samplerate=22050)
   PY
   ```

4. From a **fresh private Mac directory**, copy only the helper. Compare its
   SHA-256 with the approved Spark build before executing. Never copy keys,
   models, engine wrappers or the private bundle to the Mac.

   ```sh
   scp "${opts[@]}" "${spark}:/home/jim/git/pi-tools-and-skills/scripts/voice-desktop.py" ./voice-desktop.py
   shasum -a 256 voice-desktop.py
   ```

   Spark: `sha256sum scripts/voice-desktop.py` from the approved checkout.
   Shutdown-race fix snapshot SHA-256:
   `142be510b71c621f803477978aede1e2f36be3eacc0ae0a422668a426cdc6a1a`.
   Stop on mismatch; a later revision needs its own verified hash.
   Verify the [engine bundle](voice-desktop-test.md#engine-directory-on-spark),
   parent paths and symlink targets. Wrappers must `exec` the engine: shutdown
   terminates the direct process, not arbitrary descendants.

## Connect and talk

1. Have the approved original Spark Pi TUI ready in its own pane.
2. **Mac:** `python3 -I -B voice-desktop.py "$spark" /home/jim/git/pi-tools-and-skills/scripts/voice-stdio.py`.
   Type `yes` only for the intended devices. Note the fresh `/tmp/pi-voice-…`
   directory. Do **not** use `/voice connect` or attach a second owner.
3. **Original Spark Pi TUI:** enter `/desktop-voice /tmp/pi-voice-XXXXXXXX`
   with the exact printed directory. Verify the directory and engine bundle
   in the microphone/speaker prompt. Confirm within 120 seconds of the helper
   printing the directory. Recording starts after the handshake.
4. Say “Remember the colour amber for this conversation.” Pause. Check the
   quoted transcript in the **original Pi**. Decline it first: expect no
   submission and no playback. Repeat and approve only the intended transcript.
   Normal Pi permissions, history, provider and approvals apply.
5. Verify exactly one tagged input appears in the same branch and only its
   final settled reply plays on the intended Mac. Avoid private material:
   the reply is spoken automatically.
6. Ask “Which colour did I ask you to remember?” Repeat in the **same Pi**.
   Require `amber` from Pi and in the spoken answer. Don't include the answer
   in the second question. Record pass/fail, not audio or transcript logs.

## Check interruption on the same connection

- While Pi works on an approved turn, say two separate corrections, pausing
  after each. Pi must finish its original task. Expect no stale spoken reply
  and **only the latest correction** offered for fresh review after settlement.
  Nothing new should be submitted until you approve it.
- Interrupt a longer reply with sustained speech during synthesis or playback.
  Expect the old audio to be suppressed or flushed, then a new review prompt.
  Confirm a subsequent ordinary turn works without reconnecting.
- Stop the test if a stale reply plays, a correction is sent without review
  or the link drops solely because you spoke. A changed branch, abort, lost
  endpoint or missing flush acknowledgement is still a reason to disconnect.

## Cancel and stop

Decline a review to discard the phrase. Use `/desktop-voice stop` or Ctrl-C
in the Mac helper to end audio. Navigation, model changes or an aborted Pi run
also stop the binding. Audio stop does not cancel an already submitted Pi task.
Capture is capped at 15 seconds per phrase and 30 minutes per session.
Verify the helper exits and the private directory disappears. If consent
was refused before attachment, Ctrl-C in the helper. Never reuse a directory.
Real microphone accuracy, audible latency and live recall remain unverified.

## Manual fallback only (not acceptance)

Instead of attaching Pi, use one fresh helper and an approved interactive
Spark terminal, from the repo:

```sh
node voice-app/index.ts --reviewed /home/jim/.local/share/gravitas-desktop-test/engines /tmp/pi-voice-XXXXXXXX
```

Substitute the fresh directory. Type `LISTEN` within 60 seconds. Review each
quoted transcript and manually transfer only the intended plain text to the
original Pi; never paste commands from untrusted speech. Paste one reviewed
plain reply prefixed by the full displayed code and one space (2,000 characters
maximum). The app cannot authenticate that text. Blank Enter cancels; new
speech supersedes a pending prompt and codes expire in 120 seconds. Ctrl-C
stops the app.
