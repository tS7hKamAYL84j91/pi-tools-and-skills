// Q-operated disposable fixture only. No login, production settings, agent or channel registration.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { MatrixBridgeClient } from "../../extensions/pi-matrix/client.js";
import { MatrixJsSdkAdapter } from "../../extensions/pi-matrix/js-sdk-adapter.js";
import { privatePin } from "../../extensions/pi-matrix/private-binding.js";
import { FileSyncStateStore } from "../../extensions/pi-matrix/sync-state.js";
import { MatrixTransport } from "../../extensions/pi-matrix/transport.js";
import { DEFAULT_INGRESS, type MatrixConfig } from "../../extensions/pi-matrix/types.js";

const emit = (value: object) => process.stdout.write(JSON.stringify(value) + "\n");
let gate = "input";
const timeout = setTimeout(() => { emit({ type: "failed", gate }); process.exit(2); }, 120000);
async function main() {
	const input = createInterface({ input: process.stdin });
	const [line] = await once(input, "line");
	input.close();
	const { backend, roomId, userId, deviceId, peerUserId, accessToken, resume } = JSON.parse(line);
	assert(["cw-fixture-v1", "synapse-fixture-v1"].includes(backend) && typeof resume === "boolean" && typeof accessToken === "string" && accessToken);
	const homeserver = "https://sfu.fixture.invalid:8444";
	const trustedSenders = [peerUserId];
	const config: MatrixConfig = {
		homeserver, roomId, userId, accessToken, trustedSenders, allowAnySender: false, verifyIdentity: true,
		privateBinding: privatePin({ backend, deviceId }, homeserver, userId, roomId, trustedSenders),
		channelLabel: "matrix", maxAttachmentBytes: 1024 * 1024, allowedMimePrefixes: ["image/", "audio/"],
		storagePath: `/state/${backend}`, attachmentCachePath: `/state/${backend}/media`, ingress: DEFAULT_INGRESS,
	};
	gate = "cursor";
	const store = new FileSyncStateStore({ storagePath: config.storagePath, binding: [homeserver, userId, roomId, ""] });
	const saved = await store.load();
	assert(resume ? saved && saved.consumedEventIds.length >= 3 : !saved);
	const adapter = new MatrixJsSdkAdapter(store, { canPersistCursor: () => !channel.pendingCount("") });
	const client: MatrixBridgeClient = new MatrixBridgeClient(config, adapter);
	const channel: MatrixTransport = new MatrixTransport(client);
	const seen = new Set(saved?.consumedEventIds);
	try {
		gate = "binding-sync";
		await client.start(msg => channel.pushInbound(msg));
		for (const kind of ["text", "image", "audio"]) {
			gate = `${kind}-ready`;
			assert(client.isConnected() && !channel.pendingCount(""));
			emit({ type: "ready", kind });
			gate = `${kind}-receive`;
			while (!channel.pendingCount("")) await delay(50);
			const batch = channel.receive("");
			assert.equal(batch.length, 1);
			const message = batch[0]!;
			assert(!seen.has(message.id));
			seen.add(message.id);
			let reply: string;
			if (kind === "text") {
				assert(!message.attachments?.length && /^PI-CHECK [0-9a-f]{32}$/.test(message.text));
				reply = `PI-ACK ${message.text.slice(9)}`;
			} else {
				const file = message.attachments?.[0];
				assert(file && file.kind === kind && file.localPath && file.senderMxid === peerUserId && file.roomId === roomId && !file.encrypted);
				const bytes = readFileSync(file.localPath);
				assert(bytes.length > 0 && bytes.length <= config.maxAttachmentBytes);
				reply = `PI-${kind.toUpperCase()} ${createHash("sha256").update(bytes).digest("hex")}`;
			}
			gate = `${kind}-reply`;
			const result = await channel.send({} as never, "", reply);
			assert(result.accepted && result.reference);
			gate = `${kind}-cursor`;
			await adapter.flushCursor();
			assert((await store.load())?.consumedEventIds.includes(message.id));
			emit({ type: "delivered", kind });
		}
		gate = "drain";
		await delay(500);
		assert(!channel.pendingCount(""));
	} finally { await client.stop(); }
	emit({ type: "complete", count: 3 });
}
main().then(() => { clearTimeout(timeout); process.exit(0); }, () => { emit({ type: "failed", gate }); process.exit(2); });
