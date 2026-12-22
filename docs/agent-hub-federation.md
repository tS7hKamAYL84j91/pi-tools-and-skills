# Federated Agent Hub: two-machine tracer

**Acceptance criterion:** two agents on different machines exchange a message and its reply using Agent Hub. The feature is part of the [Agent Hub extension](../extensions/pi-agent-hub/README.md#ssh-federation-opt-in), not a separate chat program. See the [operator configuration and receiver contract](agent-hub-federation-interface.md) for deployment on a pair of hosts.

![Two Agent Hubs exchanging a message over the SSH adapter and replying via a reverse route](images/agent-hub-federation.svg)

## Where to add a transport

The Hub resolves qualified addresses, checks local identity, and manages retries. It does not interpret SSH keys or construct a network command. At startup each configured outbound address is bound to a [FederationTransport](../extensions/pi-agent-hub/federation/transport.ts) selected by name. The [SSH adapter](../extensions/pi-agent-hub/federation/ssh.ts) is the only network implementation today. The message tools cannot choose an adapter or supply an endpoint.

A future HTTP tunnel would implement `bind` and `send` and register alongside SSH in the extension entrypoint. Its receiving endpoint must authenticate the route before passing a frame to `acceptFederatedMessage`. The shared receiver validates the destination and deduplicates delivery. Neither a request body nor the tunnel itself establishes the sender's identity. The test adapter exercises this boundary without SSH; it is not an HTTP service.

## Run the tracer

From the repo root, with dependencies installed and a local Docker engine:

```sh
bash tests/agent-hub/federation-docker/run.sh
```

The script never pulls images. On Spark the default uses the cached Ubuntu-based `nvcr.io/nvidia/pytorch:26.01-py3` image plus the host's ARM64 OpenSSH server and libwrap, with GPU access disabled. Elsewhere set `HUB_TEST_IMAGE` to a **trusted, already cached** compatible Linux image containing `/usr/bin/ssh`, `ssh-keygen`, `/usr/sbin/sshd`, `useradd`, `usermod`, Bash and standard utilities. Use a Linux host with a compatible Node 25 binary and Docker support for isolated internal bridge networks. The hosts share read-only source and dependency mounts, not mutable state.

1. Docker creates `alpha` and `beta` with separate homes, keys, registries, mailboxes and network namespaces. No ports are published. Only public keys cross during provisioning. Receiver keys are restricted to one forced command and one inbound route.
2. A wrong host pin, unrelated sender key and unexpected SSH command must all fail without creating an incoming message.
3. Each container starts its own Pi SDK session with the actual Agent Hub extension. A deterministic model supplies the tool decisions; no provider or user credentials are needed. Both sessions discover the configured return route via `agent_peek`.
4. `alpha/alice` creates a fresh random challenge and sends it to `beta/bob` via `agent_send`. Hub wakes Bob. He calls `message_read`, checks provenance, and uses the returned address to send the reply. Alice must wake, read and verify the exact challenge. The driver does not copy the challenge or reply between hosts.
5. Both processes must succeed. The exit trap removes the test containers, volumes and network. No live Pi is reloaded and no host SSH settings are changed.

## Scope

Each operator controls explicit peer routes. The SSH key identifies the route, not a human, and a receipt proves durable remote acceptance, not execution. Remote text cannot carry operator permissions, process control, attachments or native reconciliation signals. Existing broadcasts remain local. Local inbox delivery still works without federation configured.

This slice supports a deliberate same-reference retry of an uncertain delivery, not a background outbox or automatic peer discovery. An offline **agent** can read its inbox later if the receiving **host** accepted delivery. If the host itself was unreachable, check the `agent_send` result and follow the documented retry rules. A durable outbound queue and routing across multiple hops are outside this tracer.
