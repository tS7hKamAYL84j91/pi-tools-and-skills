# Pi Matrix Extension

Phone ↔ agent messaging via Matrix. Enable [Agent Hub](../pi-agent-hub/README.md)
alongside this extension for count-only notifications and the messaging tools. On a notice, call
`message_read`; send a concise reply with
`message_send { channel: "matrix", message }` (use the configured
`channelLabel` if different). Read supported attachments only when needed;
never execute them.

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

Use the built-in `read` tool on the local path to inspect images or text/PDF files when needed.

Skipped attachments include the filename, MIME type, size when known, concise reason, and a recovery action—for example, asking the sender to resend below `maxAttachmentBytes` or updating `allowedMimePrefixes`.

## Provisional Surfaces

- [Matrix voice adapter](voice-host.ts): opt-in in-process API for a trusted
  MatrixRTC broker, not enabled by this extension or exposed as a command or
  model tool. The broker must authenticate Jim's call/device and private-room
  membership and bind the matching LiveKit peer/grant before `accept`. The Matrix
  adapter enforces the exact room and allowlisted full MXID. Its `close()` revokes
  only Matrix voice, not other adapters sharing the owner.
  The trusted bootstrap must instantiate one [Pi voice owner](../../lib/voice.ts)
  and share it across all authorized adapters. It handles call-scoped hangup and
  Pi session replacement/shutdown. The answer uses the current Pi model registry
  and its configured authentication without tools,
  normal Pi transcript access, or authority from speech. The bootstrap can set
  Gravitas's persona. At most two short exchanges are kept in memory and cleared
  on disconnect; transports cannot supply their own system prompt.
  Virtual models are rejected: they can route call history to different providers.
  A provider must honor cancellation and deadlines. A request that does not
  settle blocks new calls rather than allowing overlapping model requests.
  [Local JSONL child protocol](voice-stdio.ts): Pi sends `join {url,token,peer}`
  on stdin, `reply {id,text}`, and best-effort `hangup`. The child emits `ready`,
  strictly increasing positive-safe-integer `start {id}` and one final
  `turn {id,text}` per start, then `end` or EOF on disconnect. A new start
  supersedes the older turn; the child must stop old playback and reject old-id
  replies even if buffered. Use a trusted absolute executable and fixed args;
  no inherited environment, raw audio, or child diagnostics go to Pi. Other
  adapters share the same start/final/reply/hangup contract without using Matrix.
  Across adapters, a new call cannot replace the old one until its media resources
  and pending model answer both settle. Real
  MatrixRTC admission, scoped grant issuance, audio/STT/TTS, and approval of
  privacy and spend for a stable effective model endpoint remain separate integration requirements.
- Encrypted media decryption pipeline (currently defers blobs).
- HTML-to-Markdown inbound translation.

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
