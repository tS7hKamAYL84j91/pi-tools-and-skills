// Q-operated disposable pair. Private JSONL control channel only; the challenge must arrive through Matrix.
import assert from "node:assert/strict";
import { existsSync, readdirSync } from "node:fs";
import { createInterface } from "node:readline";
import { claim, verifyClaim, verifyPrior, phases, kinds, teardownKinds, observationKind, type Kind } from "./claim.ts";
import { fixtureBrowser, homeserver } from "./host.ts";
import { recognize } from "./speech.ts";
import { acceptsObservation, openCheckSession } from "./pi-session.ts";

const contexts: Array<{ close(): Promise<void> }> = [];
const lines = createInterface({ input: process.stdin });
const input = lines[Symbol.asyncIterator]();
const emit = (frame: object) => process.stdout.write(`${JSON.stringify(frame)}\n`);
let gate = "start";
function expired(): never { emit({ type: "failed", gate, timeout: true }); process.exit(2); }
let timeout = setTimeout(expired, 240000);
async function read(type: string) {
	const line = await input.next();
	assert(!line.done && line.value.length < 16384);
	const value = JSON.parse(line.value);
	assert(value.type === type);
	return value;
}

async function run() {
	const { baseUrl, serverName, roomId, user, peerUserId, mode = "enroll", pin, prior } = await read("start");
	const rollback = mode === "old-before" || mode === "old-after";
	const completed = mode === "coexist-audio" ? 2 : mode === "coexist-resume" || mode === "old-after" ? 1 : 0;
	const resume = completed !== 0;
	const triplet = mode === "teardown" ? teardownKinds : kinds;
	const coexist = mode === "coexist" || mode === "teardown" || rollback || resume;
	const remaining = rollback ? [mode === "old-before" ? phases[0] : phases[3]] : phases.slice(completed);
	const fresh = mode === "enroll" || (coexist && !resume);
	if (coexist) { clearTimeout(timeout); timeout = setTimeout(expired, 1200000); }
	assert(fresh ? pin === undefined : ["verify", "media", "voice", "coexist-resume", "coexist-audio", "old-after"].includes(mode) && typeof pin === "string" && /^[a-f0-9]{64}$/.test(pin));
	assert(baseUrl === homeserver && roomId.startsWith("!") && peerUserId !== user.userId &&
		[user.userId, peerUserId].every(id => id.endsWith(":" + serverName)) && user.deviceId && user.accessToken &&
		Array.isArray(user.storageKey) && user.storageKey.length === 32 && user.storageKey.every((b: number) => Number.isInteger(b) && b >= 0 && b <= 255));
	const profile = "/profiles/0";
	assert(fresh === (!existsSync(profile) || readdirSync(profile).length === 0));
	if (coexist && !resume) assert(!readdirSync("/profiles").some(name => name.endsWith(".claim")));
	const voiceOnly = mode === "voice";
	assert((mode === "media" || voiceOnly) === existsSync("/profiles/pi-check.claim"));
	assert(voiceOnly === existsSync("/profiles/pi-image.claim") && !existsSync("/profiles/pi-voice.claim"));
	gate = "pi-session";
	const pi = await openCheckSession(coexist ? mode : voiceOnly ? "voice" : mode === "media");
	const sessionId = pi.sessionId;
	try {
		gate = "browser";
		const host = await fixtureBrowser(contexts);
		const first = await host.launch(profile);
		gate = "device";
		const self = await first.start([user, roomId, peerUserId, pin]);
		assert(await first.call("visibleDevice"));
		gate = fresh ? "first-bootstrap" : "existing-identity";
		if (fresh) await first.call("bootstrap");
		else { assert(self.pin === pin); await first.call("checkOwner"); }
		emit({ type: "identity", identity: self.identity, pin: self.pin });
		gate = "peer";
		const { identity } = await read("peer");
		assert(identity.userId === peerUserId && identity.deviceId && identity.ed25519 && identity.curve25519);
		const trusted = await first.call("bind", identity);
		await first.call("waitSigned");
		if (mode === "media" || voiceOnly) {
			assert(trusted);
			await first.call("strictTrust");
			if (voiceOnly) {
				gate = "prior-claims";
				assert(prior && prior.text !== prior.image);
				for (const kind of ["text", "image"] as const) {
					assert(typeof prior[kind] === "string" && /^\$[A-Za-z0-9_+-]{1,254}$/.test(prior[kind]));
					verifyClaim("/profiles", { roomId, self: self.pin, peer: identity.deviceId, eventId: prior[kind] }, kind);
				}
			}
			for (const kind of ["image", "voice"] as const) {
				if (voiceOnly && kind === "image") continue;
				gate = `${kind}-receive`;
				await first.call("armCheck");
				emit({ type: "media-ready", kind });
				const message = await first.call("checkMedia", kind);
				gate = `${kind}-decode`;
				const input = kind === "image" ? `RGB ${message.rgb.join(" ")}` : recognize(Buffer.from(Int16Array.from(message.pcm).buffer));
				gate = `${kind}-delivery`;
				assert(claim("/profiles", { roomId, self: self.pin, peer: identity.deviceId, eventId: message.id }, kind));
				const reply = await pi.deliver(sessionId, input);
				assert(reply && pi.count() === (voiceOnly || kind === "image" ? 2 : 4));
				await first.call("replyCheck", reply);
				emit({ type: "media-delivered", kind });
			}
			gate = "stop";
			await read("stop");
			await first.close();
			return;
		}
		if (resume) assert(trusted);
		else {
			assert(!trusted);
			gate = "sas-request";
			async function verifyStep(method: string, ...args: unknown[]) {
				try { return await first.call(method, ...args); }
				catch {
					const diagnosis = await first.call("sasGate");
					if (/^sas-(pending|sdk-request|initiator|transaction|user|inactive|wrong-device|missing-device|conflict|await-ready|ready-pin|start|display|confirm)$/.test(diagnosis)) gate = diagnosis;
					throw Error("verification failed");
				}
			}
			await verifyStep("initiate");
			emit({ type: "initiated", pendingClear: true, requestStarted: true });
			gate = "sas-compare";
			const sas = await verifyStep("compare", true, true);
			assert(Array.isArray(sas));
			if (sas.length === 7 && sas.every(v => typeof v === "string" && v.length <= 12)) emit({ type: "sas", emoji: sas });
			else { assert(sas.length === 3 && sas.every(Number.isInteger)); emit({ type: "sas", decimal: sas }); }
			assert((await read("confirm")).match === true);
			gate = "sas-confirm";
			await verifyStep("confirm");
		}
		gate = "mutual-trust";
		await first.call("strictTrust");
		if (coexist) {
			const accepted: { phase: typeof phases[number]; kind: Kind; eventId: string }[] = [];
			const route = { roomId, self: self.pin, peer: identity.deviceId };
			const priorText = new Set<string>();
			if (completed) {
				gate = "prior-claims";
				accepted.push(...verifyPrior("/profiles", route, completed === 1 ? { before: prior } : prior, completed));
				for (const { eventId, kind } of accepted) {
					assert(await first.call("replayCheck", eventId, kind) === eventId);
					if (kind === "text") priorText.add((await first.call("checkMessage", eventId)).text);
				}
				assert(priorText.size === completed && pi.count() === 0 && host.sends() === 0);
			}
			const initial = accepted.length;
			emit({ type: "phase-ready" });
			for (const phase of remaining) {
				gate = `${phase}-begin`;
				assert((await read("begin")).phase === phase);
				for (const kind of triplet) {
					const observed = observationKind(kind);
					gate = `${phase}-${kind}-receive`;
					await first.call("armCheck");
					emit({ type: "media-ready", phase, kind });
					const msg = observed === "text" ? await first.call("checkMessage") : await first.call("checkMedia", kind);
					gate = `${phase}-${kind}-decode`;
					const observation = observed === "text" ? msg.text : kind === "image" ? `RGB ${msg.rgb.join(" ")}` : recognize(Buffer.from(Int16Array.from(msg.pcm).buffer));
					gate = `${phase}-${kind}-off-vocabulary`;
					assert(acceptsObservation(observation, observed));
					if (observed === "text") { gate = `${phase}-${kind}-fresh`; assert(!priorText.has(observation)); priorText.add(observation); }
					gate = `${phase}-${kind}-claim`;
					assert(typeof msg.id === "string" && msg.id.startsWith("$") && claim("/profiles", { ...route, eventId: msg.id, phase }, kind));
					gate = `${phase}-${kind}-pi-delivery`;
					const reply = await pi.deliver(sessionId, observation);
					assert(reply);
					gate = `${phase}-${kind}-pi-count`;
					assert(pi.count() === 2 * (accepted.length - initial + 1));
					gate = `${phase}-${kind}-reply-check`;
					await first.call("replyCheck", reply);
					accepted.push({ phase, kind, eventId: msg.id });
					emit({ type: "media-delivered", phase, kind });
				}
				emit({ type: "phase-complete", phase, count: 3 });
			}
			gate = "coexist-restart";
			await first.close();
			const resumed = await host.launch(profile);
			const reopened = await resumed.start([user, roomId, peerUserId, self.pin]);
			assert(reopened.pin === self.pin && await resumed.call("visibleDevice") && await resumed.call("bind", identity));
			await resumed.call("strictTrust");
			gate = "coexist-replay";
			for (const { phase, kind, eventId } of accepted) {
				assert(await resumed.call("replayCheck", eventId, observationKind(kind)) === eventId);
				verifyClaim("/profiles", { ...route, eventId, phase }, kind);
				assert(!claim("/profiles", { ...route, eventId, phase }, kind));
			}
			assert(accepted.length === (rollback ? initial + 3 : 12) && pi.sessionId === sessionId && pi.count() === 2 * (accepted.length - initial));
			emit({ type: "reconnected", count: accepted.length, replayBlocked: true });
			gate = "stop";
			await read("stop");
			await resumed.close();
			return;
		}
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
