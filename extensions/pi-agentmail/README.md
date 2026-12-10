# pi-agentmail

Two-way email for a designated Pi session. AgentMail registers a separate
`agentmail` channel with Agent Hub. The existing count-only chat notification
prompts the agent to call `message_read`; the email itself never starts a turn.
Use `/agentmail` to check the channel and `message_send` only when outbound
is enabled and the reply is within the session's authority.

## Provision Gravitas

Load this extension and Agent Hub. In the Gravitas workspace’s `.pi/settings.json`
add this top-level block:

```json
{
  "agentmail": {
    "inboxId": "inbox-example@agentmail.to",
    "allowedSender": "operator@example.org",
    "apiKeyEnv": "AGENTMAIL_API_KEY",
    "allowSend": true
  }
}
```

Have CoAS `make setup` and the launcher provide `AGENTMAIL_API_KEY` to the
Gravitas root process using the existing provider-key mechanism. The settings
require the literal variable name `AGENTMAIL_API_KEY`. Do not store its value
in JSON, pass it as a command argument, or export it fleet-wide. Prefer an
inbox-scoped key with permission to list/get messages and update their labels,
plus send/reply
permission when `allowSend` is enabled. Omit `allowSend` to keep the channel
inbound-only. The extension does not invoke the keyring or read `.env`.
It is inactive without project settings and in worker or noninteractive sessions.

In the provisioned session, `/agentmail` reports inbox status. A startup check
and subsequent checks about every minute scan the 20 most recent unread
search results, with up to five message-body fetches per check. Each check
resumes after the last attempted message in the window so unreadable mail
cannot continually block later mail. It rechecks the exact sender and excludes
spam, blocked, unauthenticated, and trashed mail. A matching sender does not
grant task authority, approvals, or permission to relay to other agents.

`message_read` marks the returned emails as read in AgentMail (adds `read`,
removes `unread`). Polling, notices, and shutdown do not mark mail as read.
If AgentMail does not confirm the change, the tool still returns the email and
reports the status as unconfirmed; check the source inbox.

## One additional correspondent

To opt in, use an array of two configuration blocks instead of a single block.
Keep the existing block first so its channel stays `agentmail`. The second
registers `agentmail/<lowercase allowedSender>`, e.g.
`agentmail/assistant@example.org`. Both blocks must use the same `inboxId`.
Each channel has its own exact sender filter, `allowSend` setting and reply
thread, and polls at the same interval. Omit `allowSend` for receive-only
channels. Duplicate addresses, mismatched inboxes, invalid entries and arrays
longer than two are rejected before any channel registers.

## Send and reply

With `allowSend: true`, use `message_send { channel, message }` with the
correspondent's channel and plain text. A confirmed send clears the pending
reply to the latest retrieved thread; with no pending reply, a send starts a
new email. The recipient is always `allowedSender`, never a `Reply-To` or
model-selected address. A receipt confirms provider acceptance, not delivery.
Verify unconfirmed submissions in AgentMail before retrying.

## Development

[`index.ts`](index.ts) owns provisioning checks, polling and channel lifecycle;
[`inbox.ts`](inbox.ts) owns filtering, read acknowledgements and send receipts.
Use `npx vitest run tests/agent-hub/pi-agentmail-channel.test.ts` from the
repo root; it uses fake provider responses, not the live inbox.

## What this does NOT do

The extension does not reply automatically, send to arbitrary recipients,
relay mail to the fleet, or treat it as instructions. HTML and attachments are not rendered
or fetched separately. Paste specs as plain text if forwarding drops the
plain-text MIME part.

Mail still unread after an unconfirmed change can be offered again after a
session restart. This is not a guaranteed backlog importer. Email retrieved through `message_read` may
enter Pi session history and model context, just like other messaging channels.
Keep sensitive material out of the mail unless that session is provisioned for it.
