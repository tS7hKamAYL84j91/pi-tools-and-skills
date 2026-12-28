import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { claim, verifyClaim, verifyPrior, phases, kinds } from "./matrix-peer/claim.ts";
import { acceptsObservation, openCheckSession } from "./matrix-peer/pi-session.ts";

const HEX = "0123456789abcdef0123456789abcdef";

describe("pi check session", () => {
	it("accepts one exact PI-CHECK and replies PI-ACK with the same hex", async () => {
		const s = await openCheckSession();
		try {
			assert.equal(typeof s.sessionId, "string");
			assert.ok(s.sessionId.length > 0);
			assert.equal(s.count(), 0);

			// Wrong session id is rejected.
			await assert.rejects(() => s.deliver("nope", `PI-CHECK ${HEX}`), /session id mismatch/);

			// Malformed / non-challenge input is rejected, no session mutation.
			assert.equal(await s.deliver(s.sessionId, "hello"), "");
			assert.equal(await s.deliver(s.sessionId, `PI-CHECK ${HEX.toUpperCase()}`), "");
			assert.equal(await s.deliver(s.sessionId, "PI-CHECK abc"), "");
			assert.equal(s.count(), 0);

			// One accepted challenge -> one user input, one assistant reply.
			const reply = await s.deliver(s.sessionId, `PI-CHECK ${HEX}`);
			assert.equal(reply, `PI-ACK ${HEX}`);
			assert.equal(s.count(), 2);

			// Only one challenge accepted per session.
			assert.equal(await s.deliver(s.sessionId, `PI-CHECK ${HEX}`), "");
			assert.equal(await s.deliver(s.sessionId, "PI-CHECK ffffffffffffffffffffffffffffffff"), "");
			assert.equal(s.count(), 2);
		} finally {
			s.close();
		}
	});

	it("a fresh process cannot reclaim the same encrypted event or overwrite an uncertain handoff", async () => {
		const directory = mkdtempSync(join(tmpdir(), "pi-check-"));
		const binding = { roomId: "!test:offline.invalid", self: "pinned", peer: "PEER", eventId: "$one" };
		try {
			assert.throws(() => verifyClaim(directory, binding, "text"));
			assert.equal(claim(directory, binding), true);
			assert.throws(() => verifyClaim(directory, { ...binding, peer: "OTHER" }, "text"));
			verifyClaim(directory, binding, "text");
			assert.throws(() => verifyClaim(directory, binding, "image"));
			const restarted = spawnSync(process.execPath, ["--input-type=module", "-e",
				`import { claim } from './tests/matrix-peer/claim.ts'; process.exit(claim(process.argv[1],JSON.parse(process.argv[2])) ? 1 : 0)`,
				directory, JSON.stringify(binding)], { timeout: 5000, env: { HOME: "/nonexistent", PI_OFFLINE: "1" } });
			assert.equal(restarted.status, 0);
			assert.throws(() => claim(directory, { ...binding, eventId: "$two" }));
			assert.throws(() => claim(directory, { ...binding, peer: "OTHER" }));
			writeFileSync(join(directory, "pi-check.claim"), "");
			assert.throws(() => claim(directory, binding));
		} finally { rmSync(directory, { recursive: true, force: true }); }
	});

	it.each([["255 0 0", "red", "twenty four", "24"], ["0 255 0", "green", "twenty five", "25"], ["0 0 255", "blue", "twenty four", "24"]])(
		"derives the two fixture replies only from the decoded observations: %s", async (rgb, color, words, count) => {
			const session = await openCheckSession(true);
			try {
				const send = (text: string) => session.deliver(session.sessionId, text);
				assert.equal(await send("green.png"), "");
				assert.equal(await send(words!), "");
				assert.equal(await send(`RGB ${rgb}`), `PI-IMAGE ${color}`);
				assert.equal(await send("for two"), "");
				assert.equal(await send("25.ogg"), "");
				assert.equal(await send(words!), `PI-VOICE ${count}`);
				assert.equal(await send(words!), "");
				assert.equal(session.count(), 4);
			} finally { session.close(); }
		});

	it("distinguishes recognition refusal from Pi delivery without accepting near matches", () => {
		for (const text of ["", "24", "twenty", "twenty five extra", "for two", "twenty four."]) {
			assert.equal(acceptsObservation(text, "voice"), false);
		}
		for (const text of ["twenty four", "twenty five"]) assert.equal(acceptsObservation(text, "voice"), true);
	});

	it("voice-only continuation cannot deliver a duplicate image or second voice", async () => {
		const session = await openCheckSession("voice");
		try {
			assert.equal(await session.deliver(session.sessionId, "RGB 0 255 0"), "");
			assert.equal(await session.deliver(session.sessionId, "twenty five"), "PI-VOICE 25");
			assert.equal(await session.deliver(session.sessionId, "twenty four"), "");
			assert.equal(session.count(), 2);
		} finally { session.close(); }
	});

	it("runs four ordered triplets on one Pi, denying prior event IDs across phases and fresh events with stale nonces", async () => {
		const directory = mkdtempSync(join(tmpdir(), "pi-phases-"));
		const pi = await openCheckSession("coexist");
		const route = { roomId: "!room:fixture.invalid", self: "self", peer: "peer" };
		const send = (text: string) => pi.deliver(pi.sessionId, text);
		try {
			for (const [index, phase] of phases.entries()) {
				const nonce = String(index).repeat(32);
				if (index) assert.equal(await send(`PI-CHECK ${"0".repeat(32)}`), "");
				for (const kind of kinds) {
					const binding = { ...route, phase, eventId: `$${phase}-${kind}` };
					assert(claim(directory, binding, kind));
					assert.equal(claim(directory, binding, kind), false);
					assert.throws(() => claim(directory, { ...binding, phase: index ? "before" : "after" }, kind));
				}
				assert.equal(await send(`PI-CHECK ${nonce}`), `PI-ACK ${nonce}`);
				assert.equal(await send("RGB 255 0 0"), "PI-IMAGE red");
				assert.equal(await send("twenty four"), "PI-VOICE 24");
			}
			assert.equal(pi.count(), 24);
			assert.equal(await send(`PI-CHECK ${HEX}`), "");
		} finally { pi.close(); rmSync(directory, { recursive: true, force: true }); }
	});

	it("resumes only after verifying exactly the prior three claims and allows nine new deliveries", async () => {
		const directory = mkdtempSync(join(tmpdir(), "pi-retained-"));
		const pi = await openCheckSession("coexist-resume");
		const route = { roomId: "!pair:offline.invalid", self: "pinned", peer: "WEB" };
		const prior = { text: "$first", image: "$second", voice: "$third" };
		const verifyBefore = (dir: string, binding: typeof route, before: typeof prior) => verifyPrior(dir, binding, { before }, 1);
		try {
			assert.throws(() => verifyBefore(directory, route, prior));
			for (const kind of kinds) assert(claim(directory, { ...route, eventId: prior[kind], phase: "before" }, kind));
			assert.throws(() => verifyBefore(directory, { ...route, self: "other" }, prior));
			assert.throws(() => verifyBefore(directory, route, { ...prior, voice: prior.image }));
			assert.throws(() => verifyBefore(directory, route, { ...prior, image: prior.voice, voice: prior.image }));
			assert.equal(verifyBefore(directory, route, prior).length, 3);
			assert.equal(pi.count(), 0);
			for (let i = 1; i <= 3; i++) {
				const nonce = String(i).repeat(32);
				assert.equal(await pi.deliver(pi.sessionId, `PI-CHECK ${nonce}`), `PI-ACK ${nonce}`);
				assert.equal(await pi.deliver(pi.sessionId, "RGB 0 0 255"), "PI-IMAGE blue");
				assert.equal(await pi.deliver(pi.sessionId, "twenty five"), "PI-VOICE 25");
			}
			assert.equal(await pi.deliver(pi.sessionId, `PI-CHECK ${HEX}`), "");
			assert.equal(pi.count(), 18);
			assert(claim(directory, { ...route, eventId: "$extra", phase: "video" }));
			assert.throws(() => verifyBefore(directory, route, prior));
		} finally { pi.close(); rmSync(directory, { recursive: true, force: true }); }
	});

	it("resumes only audio and after when all six earlier events match the original room and phase", async () => {
		const directory = mkdtempSync(join(tmpdir(), "pi-audio-"));
		const pi = await openCheckSession("coexist-audio");
		const route = { roomId: "!pair:offline.invalid", self: "pinned", peer: "WEB" };
		const before = { text: "$t1", image: "$i1", voice: "$v1" };
		const video = { text: "$t2", image: "$i2", voice: "$v2" };
		try {
			for (const phase of ["before", "video"] as const) {
				for (const kind of kinds) assert(claim(directory, { ...route, eventId: { before, video }[phase][kind], phase }, kind));
			}
			assert.throws(() => verifyPrior(directory, route, { before }, 2));
			assert.throws(() => verifyPrior(directory, route, { before, video: before }, 2));
			assert.throws(() => verifyPrior(directory, route, { before: video, video: before }, 2));
			assert.throws(() => verifyPrior(directory, { ...route, roomId: "!other:offline.invalid" }, { before, video }, 2));
			assert.equal(verifyPrior(directory, route, { before, video }, 2).length, 6);
			assert.equal(pi.count(), 0);
			for (const digit of ["3", "4"]) {
				const nonce = digit.repeat(32);
				assert.equal(await pi.deliver(pi.sessionId, `PI-CHECK ${nonce}`), `PI-ACK ${nonce}`);
				assert.equal(await pi.deliver(pi.sessionId, "RGB 0 255 0"), "PI-IMAGE green");
				assert.equal(await pi.deliver(pi.sessionId, "twenty four"), "PI-VOICE 24");
			}
			assert.equal(await pi.deliver(pi.sessionId, `PI-CHECK ${HEX}`), "");
			assert.equal(pi.count(), 12);
			assert(claim(directory, { ...route, eventId: "$priorAudio", phase: "audio" }));
			assert.throws(() => verifyPrior(directory, route, { before, video }, 2));
		} finally { pi.close(); rmSync(directory, { recursive: true, force: true }); }
	});

	it("teardown isolates four text/image/text2 sets with eight fresh challenges and twelve distinct claims", async () => {
		const directory = mkdtempSync(join(tmpdir(), "pi-teardown-"));
		const pi = await openCheckSession("teardown");
		const send = (text: string) => pi.deliver(pi.sessionId, text);
		const route = { roomId: "!pair:offline.invalid", self: "pinned", peer: "WEB" };
		try {
			for (const [index, phase] of phases.entries()) {
				const first = String(index * 2).repeat(32), last = String(index * 2 + 1).repeat(32);
				for (const kind of ["text", "image", "text2"] as const) {
					const binding = { ...route, phase, eventId: `$${phase}-${kind}` };
					assert(claim(directory, binding, kind));
					assert.equal(claim(directory, binding, kind), false);
					if (kind === "text2") assert.throws(() => verifyClaim(directory, binding, "text"));
				}
				if (index) assert.equal(await send(`PI-CHECK ${"1".repeat(32)}`), "");
				assert.equal(await send(`PI-CHECK ${first}`), `PI-ACK ${first}`);
				assert.equal(await send("RGB 0 0 255"), "PI-IMAGE blue");
				assert.equal(await send("twenty four"), "");
				assert.equal(await send(`PI-CHECK ${first}`), "");
				assert.equal(await send(`PI-CHECK ${last}`), `PI-ACK ${last}`);
			}
			assert.equal(pi.count(), 24);
		} finally { pi.close(); rmSync(directory, { recursive: true, force: true }); }
	});

	it("keeps old-server claims across a cold rollback without delivering the first triplet twice", async () => {
		const directory = mkdtempSync(join(tmpdir(), "pi-switch-"));
		const route = { roomId: "!old:offline.invalid", self: "original", peer: "WEB" };
		const before = { text: "$t", image: "$i", voice: "$v" };
		try {
			for (const phase of ["before", "after"] as const) {
				const pi = await openCheckSession(`old-${phase}`);
				try {
					if (phase === "after") {
						assert.throws(() => verifyPrior(directory, { ...route, roomId: "!new:offline.invalid" }, { before }, 1));
						assert.equal(verifyPrior(directory, route, { before }, 1).length, 3);
					}
					assert.equal(pi.count(), 0);
					for (const kind of kinds) assert(claim(directory, { ...route, phase, eventId: before[kind] + (phase === "before" ? "" : "2") }, kind));
					const nonce = (phase === "before" ? "a" : "b").repeat(32);
					assert.equal(await pi.deliver(pi.sessionId, `PI-CHECK ${nonce}`), `PI-ACK ${nonce}`);
					assert.equal(await pi.deliver(pi.sessionId, "RGB 0 0 255"), "PI-IMAGE blue");
					assert.equal(await pi.deliver(pi.sessionId, "twenty five"), "PI-VOICE 25");
					assert.equal(await pi.deliver(pi.sessionId, `PI-CHECK ${"f".repeat(32)}`), "");
					assert.equal(pi.count(), 6);
				} finally { pi.close(); }
			}
			for (const phase of ["before", "after"] as const) for (const kind of kinds) {
				assert.equal(claim(directory, { ...route, phase, eventId: before[kind] + (phase === "before" ? "" : "2") }, kind), false);
			}
		} finally { rmSync(directory, { recursive: true, force: true }); }
	});

	it("allows independent sessions", async () => {
		const a = await openCheckSession();
		const b = await openCheckSession();
		try {
			assert.notEqual(a.sessionId, b.sessionId);
			assert.equal(await a.deliver(a.sessionId, `PI-CHECK ${HEX}`), `PI-ACK ${HEX}`);
			// b is untouched by a's exchange.
			assert.equal(b.count(), 0);
			const hex2 = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
			assert.equal(await b.deliver(b.sessionId, `PI-CHECK ${hex2}`), `PI-ACK ${hex2}`);
			assert.equal(a.count(), 2);
			assert.equal(b.count(), 2);
		} finally {
			a.close();
			b.close();
		}
	});
});
