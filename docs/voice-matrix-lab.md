# Disposable Spark Matrix integration checks

These checks are opt-in and **only** for Q's isolated synthetic lab. They do
not run in the default test suite. No host ports, production rooms, credentials,
volumes, devices, public network or external model providers are needed. Q owns
the lab lifecycle and must verify its network and cleanup. A host shell is not
a valid test environment.

Q runs the test command through the lab's `--exec` callback inside its private
container. Mount this checkout at `/repo` read-only with its reviewed Node
packages, the mode-0600 synthetic descriptor at `/lab/lab-env.json` and the
ephemeral CA at `/lab/ca.pem`. Use the lab's verified synthetic DNS mapping,
same non-root UID, and a private `/tmp` scratch mount. The opt-in is
`PI_MATRIX_LAB_ONLY=1` with `HOME=/nonexistent`,
`NODE_EXTRA_CA_CERTS=/lab/ca.pem` and `SSL_CERT_FILE=/lab/ca.pem`. Never disable
TLS verification or install this CA on the host. The harness checks the exact
fixture host, synthetic users and paths rather than taking an arbitrary URL.

## Messaging and attachments

```sh
cd /repo
/fixture-node --experimental-transform-types tests/matrix-lab-media.mjs
```

Mount the four generated media files read-only at `/fixtures/{image.jpg,note.ogg,document.pdf,clip.webm}`.
Two real Pi Matrix bridges receive text and download all four actual files in
each direction. The harness checks eight attachment bodies for size and exact
bytes, and checks that the outsider receives 403 on join and send. Successful
delivery alone is not a pass: both bridges must stop, their request count
must stabilize, and the process must exit normally. Only the SDK's completed
HTTP deadline timers are unrefed. The voice test can also unref the SDK's RTC
scheduler sleep and leave watchdog once independent drain and owner unload
are confirmed. If other handles keep Node alive, the harness prints resource
types and timer-family counts, not stacks or payloads.

## Reviewed synthetic voice

```sh
cd /repo
/fixture-node --experimental-transform-types tests/matrix-lab-voice.mjs
```

This additionally needs the trusted test mounts supplied by Q:

- `/lab/pi-sdk`: the installed Pi SDK and its nested dependencies;
- `/rtc-venv/bin/python3`, `/pipecat-venv/bin/python`, `/issuer-venv` and
  `/pilot/lab_voice_caller.py`: the pinned synthetic runtimes and caller driver;
- `/fixtures/caller_48k.wav`: several seconds of startup silence, one generated “My favorite color is blue.”, and at least ten seconds of trailing silence so the loop cannot submit a duplicate during normal teardown;
- `/engines`: the approved local test speech assets, with executable interpreter paths valid in the container;
- `/broker/leases.sock` and `/lab-bin/broker-drained`: the disposable owner
  socket and Q's independent read-only test helper. The helper returns 0 only
  when its synthetic lease ledger has no unclosed seats. It is required before
  arm and does not independently verify SFU room deletion.

Use the lab CA at the RTC child's trusted roots **inside the disposable
container**: the production child deliberately clears inherited environment
variables. No production code is changed to accept an untrusted certificate.

The harness starts one already-seeded, tool-free, in-memory Pi SDK session
with a deterministic fixture model. Its synthetic confirmation accepts only
the expected test transcript, once. A test caller rings through the real
broker and SFU. The exact original session must receive one tagged message;
the caller's captured PCM must decode as the expected reply, not simply a
ready cue or nonzero samples. The runner waits for receiver progress after
submission, requests bounded atomic WAV snapshots from the lab caller driver,
and requires a decoded response **before hangup**. The verifier checks the
last contiguous speech interval with pre-roll and no PCM stitching. It also
reports whether the full sample and the interval decoded the same required
phrase; a segment-only pass does not rule out transport clipping. WAV format,
post-cue energy, engine failure and phrase mismatch are separate failures. The caller
hangs up, then the owner must become
safe to close, pass the independent teardown check, and unload. Startup and
failure reports give only a stage name, never tokens, transcripts or SDK
error dumps. This does not verify a human handset, acoustic echo cancellation,
encrypted Matrix media or permissions on a real account.

After reviewed mode passes, a separate fresh lab run may append
`--authenticated`. It enables the explicit synthetic account/room/session pin
and expects one tagged input with **no per-transcript prompt**. The reviewed
run does not count as evidence for this path.

## Latest observed checkpoint

The disposable messaging/media test passed with two text deliveries,
eight byte-identical attachments, outsider rejection and a natural exit 0.

Reviewed voice passed with a decoded reply, owned leave, and natural exit 0.
One separate authenticated run with the lab-only deterministic Piper shim and
post-cue slice also passed those checks. A prior authenticated decode mismatch
exited 1 without a timeout. Repeatability and the newer paired comparison
remain to be checked. Container/network/scratch cleanup passed; independent
SFU room deletion was not tested. No result here establishes production
readiness.
The harness reports only allowlisted timer origins/durations and fixed-word
presence flags on a failed synthetic decode; no recording or transcript data.
