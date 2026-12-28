// Q-operated disposable pair. Private JSONL control channel only; the challenge must arrive through Matrix.
import assert from "node:assert/strict";
import { existsSync, readdirSync } from "node:fs";
import { createInterface } from "node:readline";
import { claim } from "./claim.ts";
import { fixtureBrowser, homeserver } from "./host.ts";
import { openCheckSession } from "./pi-session.ts";

const contexts: Array<{ close(): Promise<void> }> = [];
const lines = createInterface({ input: process.stdin });
const input = lines[Symbol.asyncIterator]();
const emit = (frame: object) => process.stdout.write(`${JSON.stringify(frame)}\n`);
let gate = "start";
const timeout = setTimeout(() => { emit({ type: "failed", gate, timeout: true }); process.exit(2); }, 240000);
async function read(type: string) {
	const line = await input.next();
	assert(!line.done && line.value.length < 16384);
	const value = JSON.parse(line.value);
	assert(value.type === type);
	return value;
}

async function run() {
	const { baseUrl, serverName, roomId, user, peerUserId } = await read("start");
	assert(baseUrl === homeserver && roomId.startsWith("!") && peerUserId !== user.userId &&
		[user.userId, peerUserId].every(id => id.endsWith(":" + serverName)) && user.deviceId && user.accessToken &&
		Array.isArray(user.storageKey) && user.storageKey.length === 32 && user.storageKey.every((b: number) => Number.isInteger(b) && b >= 0 && b <= 255));
	const profile = "/profiles/0";
	assert(!existsSync(profile) || readdirSync(profile).length === 0);
	assert(!existsSync("/profiles/pi-check.claim"));
	gate = "pi-session";
	const pi = await openCheckSession();
	const sessionId = pi.sessionId;
	try {
		gate = "browser";
		const host = await fixtureBrowser(contexts);
		const first = await host.launch(profile);
		gate = "device";
		const self = await first.start([user, roomId, peerUserId]);
		assert(await first.call("visibleDevice"));
		gate = "first-bootstrap";
		await first.call("bootstrap");
		emit({ type: "identity", identity: self.identity, pin: self.pin });
		gate = "peer";
		const { identity } = await read("peer");
		assert(identity.userId === peerUserId && identity.deviceId && identity.ed25519 && identity.curve25519);
		assert(!await first.call("bind", identity));
		await first.call("waitSigned");
		gate = "sas-request";
		await first.call("initiate");
		gate = "sas-compare";
		const sas = await first.call("compare", true, true);
		assert(Array.isArray(sas));
		if (sas.length === 7 && sas.every(v => typeof v === "string" && v.length <= 12)) emit({ type: "sas", emoji: sas });
		else { assert(sas.length === 3 && sas.every(Number.isInteger)); emit({ type: "sas", decimal: sas }); }
		assert((await read("confirm")).match === true);
		gate = "sas-confirm";
		await first.call("confirm");
		gate = "mutual-trust";
		await first.call("strictTrust");
		await first.call("armCheck");
		gate = "challenge";
		emit({ type: "ready" });
		const message = await first.call("checkMessage");
		const binding = { roomId, self: self.pin, peer: identity.deviceId, eventId: message.id };
		gate = "claim";
		assert(claim("/profiles", binding));
		gate = "pi-delivery";
		const reply = await pi.deliver(sessionId, message.text);
		assert(reply && pi.count() === 2);
		gate = "encrypted-reply";
		await first.call("replyCheck", reply);
		emit({ type: "delivered", count: 1, encrypted: true });
		gate = "reconnect";
		await first.close();
		const second = await host.launch(profile);
		const reopened = await second.start([user, roomId, peerUserId, self.pin]);
		assert(reopened.pin === self.pin && await second.call("visibleDevice") && await second.call("bind", identity));
		await second.call("strictTrust");
		gate = "replay";
		const replay = await second.call("checkMessage", message.id);
		assert(replay.id === message.id && replay.text === message.text && !claim("/profiles", { ...binding, eventId: replay.id }));
		assert(pi.count() === 2 && pi.sessionId === sessionId);
		emit({ type: "reconnected", count: 1, replayBlocked: true });
		gate = "stop";
		await read("stop");
		await second.close();
	} finally { pi.close(); }
}
try { await run(); }
catch { emit({ type: "failed", gate }); process.exitCode = 2; }
finally { lines.close(); process.stdin.pause(); await Promise.allSettled(contexts.map(c => c.close())); clearTimeout(timeout); }
