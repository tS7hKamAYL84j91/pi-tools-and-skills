# Pi Matrix Extension

Phone ↔ agent messaging via Matrix. Enable [Agent Hub](../pi-agent-hub/README.md)
alongside this extension for count-only notifications and the messaging tools. On a notice, call
`message_read`; send a concise reply with
`message_send { channel: "matrix", message }` (use the configured
`channelLabel` if different). Read supported attachments only when needed;
never execute them.

## Outbound attachments

On Linux, an already-enabled Matrix channel in a trusted Pi project supports
`message_send { channel: "matrix", attachment: "diagram.png" }` on an eligible
private binding. Add `message: "Caption"` if wanted; otherwise Matrix displays
the filename. Text-only messages and replies are unchanged.

No feature settings are needed. Run `/matrix` for the local staging directory
under `~/.pi/agent/matrix-outbox/`. It is stable per homeserver, bot, private
room and recipient; a different binding gets a different directory. Any
preview-era `outboundAttachments` setting is ignored, so old staged files are
not picked up automatically.

Stage finished files intended only for that room. For example, use
`install -d -m 700 -- "$outbox"` on first use and
`install -m 600 -- diagram.png "$outbox/diagram.png"` to copy a finished file.
The outbox and file must be same-owner, and the attachment argument is only
the flat filename, not a path or URL. Links are rejected. Files are capped at
8 MiB; PNG, JPEG, PDF, Ogg and WebM require a matching suffix and signature.
This is not a malware scanner. Use an atomic rename if another process is
writing the staged file.

Delivery uses only the configured HTTPS homeserver, its existing bot credential,
and its explicit private `roomId` (never a shared room or a reply destination).
The settings must name exactly one distinct trusted peer other than the bot,
without `allowAnySender`; shared-only and ambiguous routes have no outbox.
The homeserver must confirm the bot's
identity and the room must be invite-only, not world-readable or encrypted,
with exactly those two joined accounts and no pending invites. Room state is
checked before upload and again before send; Matrix does not make that check
atomic with event submission. This is not recipient-bound encryption; shared
room history can expose earlier attachments to people admitted later. Do not
use it for material the room's history policy must not retain. Redirects and
automatic retries are disabled. A failure can leave an unreferenced upload or an unconfirmed event; inspect the
room before retrying. No peer, human or room authority is granted by this option.

The loaded extension supplies the tool; a process without this version cannot
send an attachment through it. There is no separate live sender or login. For
isolated validation, `tests/matrix-outbound-lab.mjs` uses the synthetic lab's
actual Pi SDK tool and recipient sync, then verifies downloaded PNG bytes.

## Architecture

```text
Matrix client → Homeserver → Bot (`matrix-js-sdk`)
                              ↓
              text/media filter + safe attachment cache
                              ↓
                   MatrixTransport.pushInbound()
                              ↓
                   Channel registry → message_read
```

## Development

Run `npx vitest run tests/matrix extensions/pi-matrix/tests` from the repo root.
See [decision 015](../../docs/decisions.md) for the attachment boundary.

| File | Purpose |
|------|---------|
| [`index.ts`](index.ts) | Lifecycle, channel registration and `/matrix` |
| [`client.ts`](client.ts) | Room and sender policy, sync callbacks and deduplication |
| [`attachments.ts`](attachments.ts) | Media gates, MXC download and cache |
| [`transport.ts`](transport.ts) | Inbound buffer, rate limits and reply correlation |
| [`config.ts`](config.ts) | Settings and credential resolution |

## Configuration

Use the `pi-matrix` block in your workspace's `.pi/settings.json`; a project
block takes precedence over the global block. See [setup](SETUP.md) for
provisioning. `PI_MATRIX_DISABLED=1` or a launch with
`PI_PANOPTICON_PARENT_ID` suppresses the connection.

Example:

```json
{
  "extensions": [".../extensions/pi-matrix"],
  "pi-matrix": {
    "homeserver": "https://matrix.example.net",
    "userId": "@agent-bot:matrix.example.net",
    "roomId": "!abc:matrix.example.net",
    "accessTokenEnv": "MATRIX_BOT_TOKEN",
    "trustedSenders": ["@user:matrix.example.net"],
    "channelLabel": "matrix",
    "attachmentCachePath": "~/.pi/agent/matrix-attachments",
    "maxAttachmentBytes": 26214400,
    "allowedMimePrefixes": ["image/", "application/pdf", "text/", "audio/", "video/"]
  }
}
```

| Field | Required | Default | Description |
|-------|----------|---------|-------------|
| `homeserver` | yes | — | Homeserver base URL |
| `userId` | yes | — | Bot's full MXID |
| `roomId` | no | — | Private room for unthreaded sends; confines inbound to that room and any configured shared room |
| `sharedRoomId` | no | — | Separate shared room; requires `mentionNames` |
| `mentionNames` | when shared | `[]` | Logical names to answer in the shared room (e.g. `["lead"]` for `@lead`) |
| `mentionAll` / `mentionUserIds` | no | `true` / `[]` | Allow text `@all` in the shared room; optionally recognize explicitly configured Matrix IDs in native mentions |
| `accessTokenEnv` | yes* | — | Name of an environment variable already populated by your runtime/secret manager. *Optional when `tokenSecret` is set |
| `tokenSecret` | no | — | `op://`/keychain-style secret reference resolved at startup. When both `tokenSecret` and `accessTokenEnv` are present, `tokenSecret` wins and the environment variable is never read |
| `trustedSenders` | no | `[]` (deny) | MXIDs allowed to message the bot |
| `allowAnySender` | no | `false` | Explicit dev/test escape hatch to accept messages and DM invites from any MXID |
| `channelLabel` | no | `"matrix"` | Channel name in message attribution |
| `storagePath` | no | Under `~/.pi/agent/matrix-sync/` | Sync directory scoped by private room ID or channel label. Directory mode is `0700`; `sync.json` is `0600`. |
| `attachmentCachePath` | no | `~/.pi/agent/matrix-attachments` | Local cache for downloaded attachments. Per-event cache directories are created with mode `0700`. |
| `maxAttachmentBytes` | no | `26214400` | Per-attachment download/write limit |
| `allowedMimePrefixes` | no | images, PDFs, text, audio, video | MIME classes allowed for download. Entries ending in `/` match prefixes (for example `image/`); concrete entries match exactly (for example `application/pdf`). Empty array disables MIME filtering. |

## Status and recovery

Run `/matrix` for a diagnostic summary of configuration, connection state, room, sender policy, unread count, the last safe error, and the next recovery action. In headless modes, the same summary is emitted as text rather than relying on TUI-only notifications.

The sync checkpoint keeps the opaque cursor and up to 512 recently read event
IDs together, scoped to the homeserver, account and configured rooms. This
suppresses known duplicates without dropping resumed mail by age. Cursor writes
wait for timeline processing and the unread buffer to drain. Matrix messages are
not drained into an exiting agent's best-effort shutdown follow-up.

The extension refuses an unreadable, corrupt, or mismatched checkpoint rather
than clearing it. Restore a known-good checkpoint for the same binding with Pi
stopped; do not delete it as an automatic retry. Legacy cursor-only files have
no integrity, binding check, or replay history. Bounded deduplication is not
exactly-once delivery or proof a server honored an old cursor.

The footer distinguishes `not configured`, `token unavailable`, `connecting`, `connected`, `disconnected`, and `error`. Reconnect through `/reload`; the SDK owns its sync loop, so a separate retry command would create competing lifecycle ownership. Token values are redacted from diagnostics and SDK feedback.

## Room scope

The bot accepts messages from trusted senders in `roomId` and, when configured, addressed messages in the shared room. Other joined rooms do not feed a room-bound agent. An empty `trustedSenders` list denies inbound messages by default; set `allowAnySender: true` only for auditable dev/test use.

The next send uses the room and event of the last Matrix message returned by
`message_read`. Unread or dropped messages cannot redirect it. The reply
target is consumed on the attempt, even on failure: check Matrix before
retrying to avoid duplicate sends or falling back to another room. Unthreaded
sends use the private room; they fail on shared-only connections. Without
either configured room, the last consumed room is the fallback.

The unread buffer is bounded and rate-limited. Drops produce redacted
diagnostics, not a delivery guarantee.

## Outbound rich-text formatting

Outbound Matrix replies are sent as standard Matrix custom-HTML messages:

```json
{
  "msgtype": "m.text",
  "body": "plain-text fallback",
  "format": "org.matrix.custom.html",
  "formatted_body": "<p>HTML fragment</p>"
}
```

The formatter accepts a Markdown subset and emits both a Matrix-safe HTML fragment and a readable plain-text fallback. Supported input includes `**bold**`, `*italic*`, `<u>underline</u>`, `~~strikethrough~~`, inline code, fenced code blocks, `#`/`##`/`###` headings, unordered lists (`-` or `*`), ordered lists (`1.`), horizontal rules (`---`), and blockquotes (`>`). Raw HTML is escaped except simple underline tags; plain-text fallback strips Markdown markers and uses readable symbols such as `•` for bullets, `›` for quotes, and `──────────` for rules.

## Attachments

Supported Matrix media message types: `m.image`, `m.file`, `m.audio`, and `m.video`.

When a trusted sender sends an image, PDF, or other allowed file, `message_read`
includes an `attachments` array in the message record, with fields such as
`kind`, `filename`, `mimeType`, and `localPath` when downloaded.

Recorded voice notes (`m.audio`) use this attachment path with the same sender,
room, size and MIME restrictions, even when live voice is off. Downstream
transcription uses the downloaded file; the bridge does not transcribe it or
treat it as a live call or operator instruction.

Use the built-in `read` tool on the local path to inspect images or text/PDF files when needed.

Skipped attachments include the filename, MIME type, size when known, concise reason, and a recovery action—for example, asking the sender to resend below `maxAttachmentBytes` or updating `allowedMimePrefixes`.

## Provisional Surfaces

- Encrypted media decryption pipeline (currently defers blobs).
- HTML-to-Markdown inbound translation.

### Incoming MatrixRTC rings (offline pilot)

Voice is off by default and has no tool or command. A trusted launcher can
compose [`installMatrixExtension(pi, bootstrap)`](index.ts) **instead of** the
normal text-only registration. It supplies `enabled: true`, one durable
[Pi voice owner](../pi-voice/README.md), and `getSession()` for a separate,
authenticated crypto-capable SDK client, fixed launch command, private-room
policy and trusted broker. The lead identity, room, caller allowlist and core
persona come from that lead's trusted binding, not from call event text. The
[voice lifecycle](voice-runtime.ts) attaches
ring handling on clean sync and disposes it at Pi session replacement/shutdown;
it neither configures nor changes the existing text client.

[`attachMatrixRtcRingAdmission`](voice-ring.ts) targets the installed
`matrix-js-sdk` 41.9.0 default `m.call#ROOM` slot. It accepts only fresh,
live, decrypted `org.matrix.msc4075.rtc.notification` rings referencing the
current caller membership. No legacy call invite, shared room, backlog, or
re-ring of the same membership is accepted. The SDK's `room: true` mention is
considered directed only in the configured encrypted invite-only Jim/lead room
with its complete expected roster and matching joined-member count. An explicitly
configured provisioning bot may be a room member but never a caller or an RTC
participant. The host must preload lazy-loaded members; this gate never fetches
the roster.
The gate evaluates rings only after a clean sync completes, when the SDK has
applied the batch's roster summary and sticky memberships. It drops limited,
catch-up and failed batches, and checks that the SDK store cursor is still the
last clean completed cursor before handoff.
Opt-in selects Jim's exact full MXID and one expected device
for the phone pilot; Element Web needs its own validation and opt-in.

The SDK's clear encryption shield, Matrix sender and membership `device_id`
are **not** proof that the ring and SFU participant came from the same device.
The broker must independently attest the exact decrypted ring, verified device,
current membership, LiveKit peer and sender-key lineage. It issues a scoped
owned lease with `{ join, revoked, leave }` from the existing homeserver's
approved grant route. Room/sync changes, redaction, media-key or membership
changes, proof loss and child disconnect revoke the call. `leave()` must release
only that lease and its owned SDK membership. The lifecycle keeps a grant
reservation across Pi session and extension registration replacement until
issuance and leave settle. An uncertain failure blocks new grants. The process
fence covers the durable owner and the same authenticated SDK device; a live
launcher must not duplicate that device in another process.

For a pure bearer set `launch.audio: "pcm-v1"` with a compatible child and
the same `installVoiceExtension` owner as the desktop. The `join` and matching
`ready` frames must include `audio:"pcm-v1"` in addition to the admission
fields below. After `start {id}`, send one `audio {id,pcm}` instead of `turn`;
receive `audio {id,pcm}` instead of `reply`. PCM is canonical base64, mono
signed 16-bit LE, 16 kHz in (15 s max) and 22.05 kHz out (60 s max).
Send `played {id}` after completing playback (65 s deadline). Stop playback on
the next start and discard superseded IDs. No speech models,
persona or transcript cross this bearer. There is no fallback to text frames.
Without this opt-in the existing external speech child protocol is unchanged;
the separate Gravitas pilot uses that legacy child and an injected Pi Voice
session factory, not the desktop device.

[Local JSONL child protocol](voice-stdio.ts): `join {url,token,peer,mediaKeys}`
goes only over stdin, never argv, environment, logs, Matrix events or model
inputs. Keys must be distinct, canonical padded 16-byte base64, local index 0
and remote index 0–255. Pi always adds `--require-e2ee` to the trusted absolute
child executable and requires `{type:"ready",encrypted:true}` before any speech.
The child sends increasing `start {id}`, one `turn {id,text}` and `end` or EOF;
Pi sends correlated `reply {id,text}` and best-effort `hangup`. The child stops
older playback on a new start. The shared owner answers without tools, normal
Pi history or speech authority and keeps at most two short in-call exchanges.
It prevents overlap until media and model work settle and rejects virtual models.

**Not runnable on the deployed host yet.** No trusted production `getSession`,
ring-device attestor, or membership-checking grant issuer for the current
homeserver is supplied here. [SDK remote key evidence](voice-keys.ts) consumes
only authenticated `ReceivedToDeviceMessage` events for the expected device
and exact active member/room/default call; it does not prove the ring's device
or the LiveKit peer. The existing unencrypted rooms are ineligible. Use the
existing Tailscale/homeserver deployment, not a replacement. Before opt-in,
prove Element X device/key/media interoperability,
scoped leave and cancellation, and approve the stable effective model endpoint.
Element Web follows separately. Tests run real SDK event processing with
synthetic crypto, grants and child stdio, not a live call.

[Element X Apple 26.12.3](https://github.com/element-hq/element-x-ios/releases/tag/release/26.12.3)
ships embedded Element Call 0.30.2 (JS SDK 45.4) and a separate native Labs
implementation. The offline profiles cover classic member state and both
[45.4 key envelopes](https://github.com/matrix-org/matrix-js-sdk/blob/v45.4.0/src/matrixrtc/ToDeviceKeyTransport.ts),
including the claimed-device cross-check present in that release; only SDK
verification supplies device trust. Timestamp-less keys require a proven
fresh per-call member ID from the broker, not a reusable MXID or device ID.
The Apple Silicon iPad-app listing
is not a native macOS or Element Web build. Neither the Apple binary nor its
actual call mode has been verified on the deployed homeserver.

### Trusted-local SFU (separate offline policy)

E2EE-required is the default. The trusted launcher may explicitly compose a
`trustedLocalSfu: {sfuUrl,sfuRoom}` policy with independent WSS and SFU room
pins for an existing non-E2EE, invite-only lead room. This profile never accepts an encrypted room and never
kicks in when encrypted admission fails. The SFU and its host can read audio;
Tailscale, WSS and DTLS-SRTP protect transport, not audio from the SFU.

`issueTrustedLocalGrant` must return independently authenticated issuer evidence
for the caller account/device, exact room/slot/ring/member events, broker session
and SFU room/peer. The receipt is short-lived and separate from the join token. Its issuer session
nonce is single-use across re-registration in one Pi process. The issuer still
owns replay protection across process restarts. For the Client-Server issuer
set `trustedLocalSfu.peerIdentity: "msc4195"` explicitly. The caller's published
transports and the SDK-selected transport must all match the pinned URL, with
no legacy JWT-service fallback. The
[MSC4195 peer mapping](https://github.com/matrix-org/matrix-spec-proposals/blob/main/proposals/4195-matrixrtc-livekit.md#livekit-participant-identities)
uses exact sender and member ID even for classic member state. This mapping
is not device or peer authentication; receipt and live-seat proof are still
required. A legacy `MXID:device` peer cannot substitute in this profile.
The issuer may provision a narrowly scoped seat before the stock caller
publishes membership, but media waits for an authenticated binding after the
fresh ring. A clear room event, reusable member ID, `whoami` or JWT alone is not
that proof. The runtime requires an owned leave and continuous revocation path.

The child is launched with `--trusted-local-sfu` for this policy only. The
pinned grant goes over stdin with `policy: "trusted-local-sfu"`, expected
`sfuRoom`, and **no** media keys. The child must check the connected room before
media and report that room in `ready` with `encrypted:false`,
`policy:"trusted-local-sfu"` and `dtlsSrtp:true`. This is a trusted child
transport check, not peer authentication. Local readiness must arrive before
the handoff receipt expires; continued authorization uses explicit revoke/leave,
not token expiry. Keep the SFU
private (WSS/ICE reachable only in the approved trust boundary, no recording).
There is no production issuer of the final binding, no downgrade and no live
configuration in this package.

For a future approved launch, keep the existing text SDK untouched: it is
constructed without a device ID and is not a verified call-device client.
Use [`prepareOwnedLocalMatrixVoice`](voice-owned-sdk.ts) with a separately
provisioned call device, trusted launcher-supplied authorization, one durable
Pi voice owner and the real scoped issuer/attestor. The helper verifies exact
`whoami` account and device before starting a separate SDK sync with its own
memory store; it never joins or modifies the room. Compose `installMatrixExtension`
with the returned bootstrap instead of loading the text extension twice. A
separate call-only Pi host must register voice only, never a second text sync.
The owned SDK pins its HTTPS homeserver origin and rejects redirects. A stale
Pi session aborts the startup transport even if SDK preflight has already
entered `startClient()`, then closes any canceled startup instance. The owner
must approve its effective voice model endpoint separately from text.
[`createUnixTrustedLocalBroker`](voice-lease-client.ts) is an optional owner-side
client for the isolated authority: `POST /leases` streams one NDJSON grant and
then revocation over an owned 0600 Unix socket under a 0700 directory. It uses
no TCP or bearer in requests. Stream loss stops usable audio through the
lease's revocation signal. A 403 confirms no seat; ambiguous acquisition or
a failed teardown stays fenced. Reuse requires an exact owned `DELETE` 204
confirming teardown (or terminal expiry proved by the authority), never token
expiry alone. The process fences active lease IDs and receipt nonces across
clients for the same socket path or verified inode, retaining active IDs
through teardown.
The socket path and same-UID process boundary must belong to
the trusted launcher; this is not a public authorization interface.
For rollback, disarm the broker and revoke only its leases, wait for media and
leave to settle, then close the owned SDK and omit the voice bootstrap from the
next authorized launch. The current host still lacks the final verified issuer,
discovery/leave and private ICE readiness; no dummy broker is supplied.

### Gravitas-only owner launch

The optional [`await loadMatrixVoice()`](index.ts) loads the verified key watcher and named pilot only when requested.
The [named pilot launcher](voice-gravitas-pilot.ts) does not register text or
read credentials/settings. It is disabled unless the trusted call-only host
explicitly composes it for `gravitas`, with the exact approved workspace,
private room, bot/call-device identity, and Jim’s authenticated MXID. There is
no permanent handset pin: the broker must independently verify the current
emitting device for the fresh committed ring, active member and issuer seat.
Pi checks that device against the current call, never a room-event claim
alone. Do not load a second text extension or reload the active text Pi.

The owner supplies the exact private Unix socket, pinned WSS URL, fixed local
child paths, and a dedicated authorization callback. The socket is checked before
consulting custody. Before consuming each grant Pi asks `POST /target` for that
exact attested ring/current member's preassigned room and lead identity. The
`POST /leases` receipt and join must agree with that independent target on the
same socket. Pi verifies the current caller device and uses its own dedicated
SDK device to publish and observe classic lead state (no outgoing ring or
keys) before launching the child. The receipt authorizes initial readiness for
up to 30 seconds; `liveUntil` and broker revoke govern active media. There is
one active call owner across devices. The next call requires a new ring,
member, nonce and room after lead leave, broker acknowledgement and child
release. Unknown teardown stays closed to subsequent calls.

This pilot pins the approved direct `openai-codex/gpt-6.3-astra` Responses
route at `https://chatgpt.com/backend-api/codex/responses` for text-only inference.
The pin checks the selected and auth-resolved model, forces SSE, and denies
request URL drift or redirects. No tools, audio, virtual model, profile switch
or fallback. Separate owner custody supplies provider auth; the host must still
enforce endpoint/egress policy. No text model or Clover setting is changed.

#### Separate voice-only Pi (operator handoff)

1. Stage the exact reviewed JS build with production dependencies in a separate
   owner-only directory. Copy [the disabled binding](gravitas-voice-binding.ts.example)
   to `binding.ts` beside its `build/` directory and resolve the paths against
   that build. Use only the approved private room, homeserver, voice device,
   local child bundle and Unix socket. Implement the in-process custody
   callback on the trusted host; no tokens in this file, argv, logs or shell
   wrapper. Provision a new Pi agent-dir with only the approved model and
   provider authorization and verify workspace trust there independently. Do
   not copy the active Pi profile.
2. Leave the binding disabled pending joint Q/owner approval. From a separate
   owner-only terminal, not the text Pi, run the reviewed helper with absolute
   paths (it runs Pi in the foreground):

   ```sh
   ./scripts/run-gravitas-voice-only.sh /approved/workspace /owner/voice-pi /owner/binding.ts
   ```

   This disables extension/package auto-discovery, skills, MCP, themes,
   context files, tools and persistent sessions. The one explicit extension
   handles ordinary text input without prompting. No startup network from Pi
   itself (`--offline`); the approved voice SDK/provider still need their
   pinned routes. Do not run a second voice binding or reload/switch the voice
   session during a call.
3. Before requesting a call, `/gravitas-voice-status` (or `pilot.status()` for
   the owner host) must show `ready:true`: dedicated identity was verified and
   the configured private room's admission is attached to a clean SDK cursor.
   The boolean report includes `disarmed` and `safeToClose`; it contains no
   room, device, call or authorization identifiers. It does not prove remote
   issuer or media readiness. The live gate is a joint run against the exact Q/Pi/child pins: separate
   stock Element Web (Element Call, not Legacy Call) and iPhone Element X
   calls that establish the authenticated device-to-event-to-seat chain,
   show the lead participant, hear reply audio, invoke no text bridge, and
   leave before the next call. Also verify simultaneous-call denial,
   discovery/leave, selected private ICE/ACLs, token-safe logging and rollback.
   An offline or synthetic pass does not approve a switch.
4. Rollback: `/gravitas-voice-disarm` in the voice Pi; Q stops admission and
   revokes the exact owned lease/SFU room. Verify lead state leave, broker
   acknowledgement and child exit. When `safeToClose:true` and Q has independently
   confirmed teardown, run `/gravitas-voice-close-drained` and quit that Pi. The
   underlying `closeAfterBrokerDrain()` returns `false` without closing the SDK
   if the local ownership state has not settled. If any acknowledgement is missing, hold admission and
   let Q reconcile the owned call; a closed stream or process is not teardown
   proof. Remove/disable just the voice binding on the next launch and verify
   normal text/discovery remain intact.

## Security model

Matrix messages and attachments are external input. Sender filtering checks
the full Matrix ID, not the displayed localpart. A permitted sender or room
does not itself grant task authority, approvals, or relay rights. Agent Hub
wraps read messages as external input; attachments stay inert unless opened
explicitly. Keep `trustedSenders`, `maxAttachmentBytes`, and
`allowedMimePrefixes` restrictive.

Encrypted room events require `matrix-js-sdk` crypto configuration before the SDK can emit decrypted `m.room.message` events. Encrypted media blobs (`content.file`) remain deferred because decryption downloads the encrypted blob before callers can enforce this extension's size limit; `message_read` surfaces an attachment error with the MXC/event metadata instead of silently dropping it.

## What this does NOT do

- Does not deploy or configure a Matrix homeserver.
- Does not create accounts, mint tokens, write secrets, or install shell environment hooks.
- Does not parse or execute attachments automatically.
- Does not bypass `trustedSenders`, MIME, or size gates.
- Does not own TLS, E2EE device setup, token storage, or cache cleanup policy.
