# pi-agentmail

Two-way email for a designated Pi session. AgentMail registers a separate
`agentmail` channel with Agent Hub. The existing count-only chat notification
prompts Gravitas to call `message_read`; the email itself never starts a turn.

## Provision Gravitas

Load this extension and Agent Hub. In the Gravitas workspace’s `.pi/settings.json`
add this top-level block:

```json
{
  "agentmail": {
    "inboxId": "jim-2605@agentmail.to",
    "allowedSender": "jimandsalbrown@gmail.com",
    "apiKeyEnv": "AGENTMAIL_API_KEY",
    "allowSend": true
  }
}
```

Have CoAS `make setup` and the launcher provide `AGENTMAIL_API_KEY` to the
Gravitas root process using the existing provider-key mechanism. The settings
reference only the variable name. Do not store the value in JSON, pass it as a
command argument, or export it fleet-wide. Prefer an inbox-scoped key with
permission to list/get messages and update their labels, plus send/reply
permission when `allowSend` is enabled. Omit `allowSend` to keep the channel
inbound-only. The extension does not invoke the keyring or read `.env`.
It is inactive without project settings and in worker or noninteractive sessions.

In the provisioned session, `/agentmail` reports inbox status. A startup check
and subsequent checks about every minute scan the 20 most recent unread
search results, with up to five message-body fetches per check. Each check
resumes after the last attempted message in the window so unreadable mail
cannot continually block later mail. It rechecks the exact sender and excludes
spam, blocked, unauthenticated, and trashed mail. The sender filter is not proof
of authorization.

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

With `allowSend: true`, use `message_send` with the correspondent's channel name and a
plain-text `message`. As with Matrix, the next successful send replies in the
latest retrieved thread; with no pending reply, it starts a new email. The
recipient is always `allowedSender`, never a `Reply-To` or address chosen by
the model. A receipt means AgentMail accepted the submission, not that Gmail
delivered it. Verify unconfirmed submissions in AgentMail before retrying.

## What this does NOT do

The extension does not reply automatically, send to arbitrary recipients,
relay mail to the fleet, or treat it as instructions. HTML and attachments are not rendered
or fetched separately. Paste specs as plain text if forwarding drops the
plain-text MIME part.

Mail still unread after an unconfirmed change can be offered again after a
session restart. This is not a guaranteed backlog importer. Email retrieved through `message_read` may
enter Pi session history and model context, just like other messaging channels.
Keep sensitive material out of the mail unless that session is provisioned for it.
