# pi-agentmail

Receive-only email for a designated Pi session. AgentMail registers a separate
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
    "apiKeyEnv": "AGENTMAIL_API_KEY"
  }
}
```

Have CoAS `make setup` and the launcher provide `AGENTMAIL_API_KEY` to the
Gravitas root process using the existing provider-key mechanism. The settings
reference only the variable name. Do not store the value in JSON, pass it as a
command argument, or export it fleet-wide. Prefer an inbox-scoped key with
message-read permission. The extension does not invoke the keyring or read `.env`.
It is inactive without project settings and in worker or noninteractive sessions.

In the provisioned session, `/agentmail` reports inbox status. A startup check
and subsequent checks about every minute scan the 20 most recent search
results, with up to five message-body fetches per check. It rechecks the exact
sender and excludes spam, blocked, unauthenticated, and trashed mail. The sender
filter is not proof of authorization.

## What this does NOT do

The extension does not send, mark mail read, relay it to the fleet, or treat it
as instructions. Plain text is bounded; HTML and attachments are not rendered
or fetched separately. Paste specs as plain text if forwarding drops the
plain-text MIME part.

Deduplication is per active Pi session; a restart can offer mail again. This is
not a guaranteed backlog importer. Email retrieved through `message_read` may
enter Pi session history and model context, just like other messaging channels.
Keep sensitive material out of the mail unless that session is provisioned for it.
