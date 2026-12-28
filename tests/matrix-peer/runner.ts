// Run by the disposable fixture owner, never with live credentials. Print gates only.
import { existsSync, readdirSync } from "node:fs";
import { fixtureBrowser, homeserver } from "./host.ts";
import { isDeepStrictEqual } from "node:util";
import assert from "node:assert/strict";

type User = { userId: string; deviceId: string; accessToken: string; storageKey: number[] };
type Checkpoint = { identities: [string, string]; oldEventId: string; mediaEventIds: string[] };
let gate = "input";
const contexts: Array<{ close(): Promise<void> }> = [];
const timeout = setTimeout(() => { console.log(JSON.stringify({ gate, timeout: true })); process.exit(2); }, 150000);
async function run() {
	let input = "";
	for await (const chunk of process.stdin) { input += chunk; assert(input.length < 16384); }
	const { phase, baseUrl, serverName, roomId, users, checkpoint } = JSON.parse(input) as {
		phase: "checkpoint" | "resume" | "diagnose" | "enroll" | "unsigned"; baseUrl: string; serverName: string; roomId: string; users: [User, User] | [User, User, User]; checkpoint?: Checkpoint };
	assert(baseUrl === homeserver && users.length === (phase === "unsigned" ? 3 : 2) && users[0].userId !== users[1].userId && roomId.startsWith("!") &&
		users.every(u => u.userId.endsWith(":" + serverName) && u.deviceId && u.accessToken && u.storageKey.length === 32));
	const validId = (id: string) => /^\$[A-Za-z0-9_+-]{1,254}$/.test(id);
	if (phase === "unsigned") assert(users[2] && users[2].userId === users[1].userId && users[2].deviceId !== users[1].deviceId);
	if (phase === "enroll") assert(checkpoint === undefined);
	else assert((phase === "resume" || phase === "diagnose" || phase === "checkpoint" || phase === "unsigned") && checkpoint?.identities.length === 2 && checkpoint.identities.every(pin => /^[a-f0-9]{64}$/.test(pin)) &&
		validId(checkpoint.oldEventId) && checkpoint.mediaEventIds.length === (phase === "diagnose" || phase === "unsigned" ? 0 : 4) && checkpoint.mediaEventIds.every(validId) &&
		new Set([checkpoint.oldEventId, ...checkpoint.mediaEventIds]).size === checkpoint.mediaEventIds.length + 1);
	gate = "tls";
	const host = await fixtureBrowser(contexts);
	gate = "browser";
	async function launch(i: number) {
		const profile = `/profiles/${i}`;
		const fresh = phase === "enroll" || (phase === "unsigned" && i === 2);
		assert(fresh === (!existsSync(profile) || readdirSync(profile).length === 0));
		return host.launch(profile);
	}
	const a = await launch(0), b = await launch(1);
	gate = "initial-sync";
	const [alice, bob] = await Promise.all([
		a.start([users[0], roomId, users[1].userId, checkpoint?.identities[0]]),
		b.start([users[1], roomId, users[0].userId, checkpoint?.identities[1]]),
	]);
	async function checkVisible() {
		gate = "visible-devices";
		assert(await a.call("visibleDevice") && await b.call("visibleDevice"));
	}
	if (phase === "unsigned") {
		gate = "extra-device";
		const c = await launch(2);
		const extra = await c.start([users[2], roomId, users[0].userId]);
		assert(extra.pin !== bob.pin && await a.call("visibleDevice"));
		gate = "unsigned-extra-denial";
		assert(await a.call("unsignedExtra", bob.identity, extra.identity));
		gate = "unsigned-origin-denial";
		assert(await c.call("unsignedSelf", bob.identity, alice.identity));
		assert(host.sends() === 0);
		await a.close(); await b.close(); await c.close();
		console.log(JSON.stringify({ originalVerified: true, unsignedExtra: true, recipientDenied: true, originDenied: true, roomSends: host.sends() }));
		return;
	}
	await checkVisible();
	gate = "device-inventory";
	const trust = await Promise.all([a.call("bind", bob.identity), b.call("bind", alice.identity)]);
	if (phase === "diagnose" && checkpoint) {
		gate = "diagnose-ciphertext";
		const flags = await b.call("diagnose", checkpoint.oldEventId);
		assert(Object.values(flags).every(v => typeof v === "boolean"));
		await a.close(); await b.close();
		console.log(JSON.stringify({ keysStable: true, mutualTrust: trust.every(v => v === true), ...flags }));
		return;
	}
	if (phase === "enroll") {
		assert(trust.every(v => v === false));
		gate = "empty-identities";
		await Promise.all([a.call("checkEmpty"), b.call("checkEmpty")]);
		gate = "unsigned-denial";
		assert(await a.call("blocked") && await b.call("blocked") && host.sends() === 0);
		gate = "first-owner-bootstrap";
		await a.call("bootstrap");
		gate = "second-owner-bootstrap";
		await b.call("bootstrap");
		gate = "owner-signatures";
		await Promise.all([a.call("waitSigned"), b.call("waitSigned")]);
		gate = "request";
		const tx = await a.call("initiate");
		gate = "accept";
		await b.call("accept", tx);
		gate = "compare";
		const [one, two] = await Promise.all([a.call("compare", true), b.call("compare", false)]);
		assert(Array.isArray(one) && one.length === 3 && isDeepStrictEqual(one, two));
		gate = "confirm";
		await Promise.all([a.call("confirm"), b.call("confirm")]);
		gate = "mutual-identity-verification";
		await Promise.all([a.call("strictTrust"), b.call("strictTrust")]);
		console.log(JSON.stringify({ selfSignatures: true, mutualIdentityTrust: true, unsignedDenied: true }));
		gate = "verified-control";
		const oldEventId = await a.call("send", -1);
		assert(validId(oldEventId));
		await b.call("receive", oldEventId, -1);
		await checkVisible();
		await a.close(); await b.close();
		const identities = [alice.pin, bob.pin];
		assert(identities.every(p => typeof p === "string" && /^[a-f0-9]{64}$/.test(p)));
		console.log(JSON.stringify({ enrolled: true, text: true, visiblePerUser: 1, checkpoint: { identities, oldEventId, mediaEventIds: [] } }));
		return;
	}
	assert(checkpoint);
	gate = "restored-trust";
	assert(trust.every(v => v === true));
	gate = "restored-cross-signing";
	await Promise.all([a.call("strictTrust"), b.call("strictTrust")]);
	if (phase === "resume") {
		gate = "history";
		await b.call("receive", checkpoint.oldEventId, -1);
		for (const [i, id] of checkpoint.mediaEventIds.entries()) {
			gate = "history-media-" + i;
			await b.call("receive", id, i);
		}
		gate = "fresh-text";
		await a.call("receive", await b.call("send", -2), -2);
		for (let i = 0; i < 4; i++) {
			gate = "fresh-media-" + i;
			await a.call("receive", await b.call("send", i), i);
		}
		await checkVisible();
		await a.close(); await b.close();
		console.log(JSON.stringify({ keysStable: true, trustRestored: true, oldText: true, freshText: true, oldMedia: 4, freshMedia: 4, visiblePerUser: 1 }));
		return;
	}
	assert(phase === "checkpoint" && host.sends() === 0);
	gate = "encrypted-send";
	const oldEventId = await a.call("send", -1);
	assert(validId(oldEventId));
	gate = "encrypted-receive";
	await b.call("receive", oldEventId, -1);
	const mediaEventIds = [];
	for (let i = 0; i < 4; i++) {
		gate = "send-media-" + i;
		const id = await a.call("send", i);
		assert(validId(id));
		gate = "receive-media-" + i;
		await b.call("receive", id, i);
		mediaEventIds.push(id);
	}
	const ids = [oldEventId, ...mediaEventIds];
	assert(new Set(ids).size === 5 && ids.every(id => id !== checkpoint.oldEventId && !checkpoint.mediaEventIds.includes(id)));
	await checkVisible();
	await a.close(); await b.close();
	const identities = [alice.pin, bob.pin];
	assert(isDeepStrictEqual(identities, checkpoint.identities));
	console.log(JSON.stringify({ trustRestored: true, visiblePerUser: 1, media: 4, checkpoint: { identities, oldEventId, mediaEventIds } }));
}
try { await run(); }
catch { console.log(JSON.stringify({ gate, passed: false })); process.exitCode = 2; }
finally { await Promise.allSettled(contexts.map(c => c.close())); clearTimeout(timeout); }
