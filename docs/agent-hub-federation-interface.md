# Agent Hub federation: backend integration contract

The wire adapters live under `lib/transports/federation/` and the local receiver lives under `extensions/pi-agent-hub/federation/`; it does not register tools, read live settings, or change local routing. The integration owner must opt in explicitly and select an exact route from operator-owned configuration **for the current local sender and qualified destination**. Never build a route, SSH arguments, or a registry identity from `agent_send` input. Local names (including existing namespaces) retain their existing meaning; a missing federation route must not be guessed and a local/remote collision must fail closed.

## Interfaces

- `transport.ts`: `FederationTransport` supplies a unique `name` and `bind(settings)` returning a `FederationRoute` with `to`, an opaque `credentialId` and `send(text, reference?)`. The extension supplies the adapter list at startup. An outbound entry uses `transport: "ssh"` explicitly or omits it for backward compatibility. Unknown or ambiguous transports disable the configuration; no fallback or arbitrary plugin loading. An adapter must validate its own settings, authenticate the endpoint, bind one credential per directed route and return `accepted` only for a matching durable receipt. On ingress, the transport maps a verified identity to `InboundFederationRoute` independently of the frame. The [architecture drawing](images/agent-hub-federation.svg) shows the boundary.

- `ssh.ts`: `sendFederatedMessage(route: SshFederationRoute, text: string, reference?: string): Promise<FederationSendResult>`. A route is `{ to, host, user, port?, identityFile, knownHostsFile }`; `to` is canonical `host/agent`, while `host` is the pinned SSH endpoint. `parseSshFederationRoute(value)` checks the config shape without accessing the filesystem. The sender requires both file paths to be absolute, without spaces or symlink components, and both files mode `0600`. `FederationSendResult` is `{ status: "accepted" | "unknown" | "rejected", reference: string }`. `accepted` is a matching receipt and successful SSH exit; `unknown` is a possibly delivered attempt. Retry an unknown result with the **same route, reference and exact text**; no automatic retry or local queue. `rejected` means local input validation failed before launch.
- `mailbox.ts`: `InboundFederationRoute` is `{ from, to, mailboxPath }`, where both addresses are qualified and the mailbox is an absolute private directory dedicated to this one incoming route. `acceptFederatedMessage(route, frame)` checks a bounded, versioned text-only frame and returns its receipt after durable Maildir acceptance. `readFederatedMessages(route)` returns `{ reference, from, text, ts }[]`; `acknowledgeFederatedMessage(route, reference)` moves to retained `cur/`. Integration must not use native inbox pruning or treat an incoming federation message as an operator instruction, human message, or local `senderId`. It owns recipient selection, polling/notification, and presenting federation provenance separately from native identities.
- `scripts/agent-hub-receive.ts`: one forced-command invocation consumes one bounded UTF-8 JSON frame on stdin and returns one receipt on stdout. Its only argument is the absolute path to a trusted, private receiver route descriptor. With Node 25 from a fresh checkout (no build or install): `/absolute/path/to/node /absolute/checkout/scripts/agent-hub-receive.ts /absolute/private/route.json`. The descriptor is exactly `{ "from": "hub-a/agent-a", "to": "hub-b/agent-b", "mailboxPath": "/absolute/private/inbox-for-a" }`; use mode `0600` and pre-create the route mailbox as a receiver-owned `0700` directory. The CLI imports no live Hub or registry code. Bind a dedicated source key with OpenSSH `restrict,command="…"` and that exact invocation. The sender requests the constant `/bin/false` (inert if the forced command is missing); the CLI requires that value in `SSH_ORIGINAL_COMMAND`. No identity, mailbox path, or command comes from the request. No live SSH configuration is installed by this worktree.

## Extension opt-in (integration)

Point `PI_AGENT_HUB_FEDERATION_CONFIG` at an **absolute**, current-user-owned, private (`0600`) JSON file per participating Pi launch. No default file or project setting is loaded. For the Pi registered locally as `gravitas` on `spark`:

```json
{
  "self": "spark/gravitas",
  "outbound": [
    { "transport": "ssh", "to": "mac/researcher", "host": "mac-ssh", "user": "hub", "port": 22, "identityFile": "/private/spark-to-mac/key", "knownHostsFile": "/private/spark-to-mac/known_hosts" }
  ],
  "inbound": [
    { "from": "mac/researcher", "to": "spark/gravitas", "mailboxPath": "/private/spark-inbox/from-mac" }
  ]
}
```

`self` is the operator-chosen host label plus the active native root agent name normalized to lowercase **at session startup** (lowercase `a-z`, digits, `-`; 1–32 chars per segment, starting alphanumeric). Use a distinct host label per machine. Namespaced/scoped children do not inherit federation. Renaming a mismatched root after startup will not activate it. Only listed outbound addresses can be sent to. Each inbound entry must match that receiving host's forced-command descriptor and use its own absolute private Maildir. On `mac`, reverse `self`, `from`, and `to`, and use that host's own key, known-hosts file and incoming Maildir. `port` is optional. Do not reuse the outbound key across routes. Reload the participating session after changing the file.

If acceptance is unconfirmed, `agent_send` accepts `retryReference` for that session's recent unknown sends only, with the same exact destination and text. There is no durable outbound queue or automatic retry. Run `bash tests/agent-hub/federation-docker/run.sh` for the isolated two-host check.

Wire v1: `{ version: 1, to, reference, text }` → `{ version: 1, reference }`. References are Maildir filenames, carried unchanged for retries. Address and transport policy are operator configuration, not discovery. Receipt means durable acceptance, not processing or execution. Text carries no authority. Only explicit directed routes are supported; no broadcast, forwarding, history, attachments, or control metadata.

## Verification and limits

```sh
node --version  # receiver invocation verified with v25.8.0
./node_modules/.bin/vitest run tests/agent-hub/federation.test.ts
```

Tests run the actual receiver CLI in fresh Node processes with separate disposable Maildirs; only the outbound SSH process is substituted. A real OpenSSH/Docker test is separate. For that test, use `/usr/bin/ssh`, dedicated receiver accounts/keys (or one strictly forced command per key in a receive-only account), independently pinned host keys, and receiver state plus executable/descriptor paths not writable by remote peers. A nondefault port needs the appropriate `[host]:port` OpenSSH known-hosts entry. The logical address is not a DNS name or a local registry entry.

Text is bounded to 4 KiB UTF-8. Each route mailbox admits at most 1,024 messages total across unread `new/` and retained `cur/`. At capacity, new references receive no receipt (the SSH sender reports `unknown`); exact replays still receive a receipt and conflicting replays still fail. Acknowledging a message does not free a slot, and there is no automatic pruning.

`readFederatedMessages(route)` opens at most 32 unread bodies per call. Acknowledge that batch before reading the next. For polling, use `countFederatedMessages(route)`: it counts reference-shaped names in `new/` without opening bodies. This is a snapshot, not a content or delivery check.

For capacity recovery, pause the route, drain unread messages, reconcile outstanding retries and archive the intact private mailbox. To resume with an empty mailbox, retire the old route and key and provision a fresh one; do not replay old references into the new mailbox. Deleting `cur/` or pointing the same route at empty state permits old deliveries to be accepted again. There is no background retry or durable outbound queue; keep the reference and exact text for retrying an `unknown` outcome on the original route.

Do not share a mailbox between routes or use it as a native Hub inbox. Mailboxes need a local filesystem with atomic rename, advisory-lock hard links, and directory `fsync`; provision the private base durably before use. A receiver killed while holding `delivery.lock` can leave a stale lock: verify the recorded process is gone before operator recovery. The receiver does not guarantee exactly-once reading or execution.
