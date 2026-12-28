// Isolated fixture owner only. Never launch on an original profile. No Pi, login or server access.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readdirSync } from "node:fs";
import { createRequire } from "node:module";
import { verifyClaim } from "./claim.ts";
import { recognize } from "./speech.ts";

let gate = "input";
const timer = setTimeout(() => { console.log(JSON.stringify({ gate: "timeout" })); process.exit(2); }, 60000);
try {
	let raw = "";
	process.stdin.setEncoding("utf8");
	for await (const chunk of process.stdin) { raw += chunk; assert(raw.length < 480000); }
	const payload = JSON.parse(raw);
	const { self, peer, storageKey, roomId, event, cipherBase64 } = payload;
	assert(!payload.accessToken && !self.accessToken && !peer.accessToken && Array.isArray(storageKey) && storageKey.length === 32 &&
		storageKey.every((n: number) => Number.isInteger(n) && n >= 0 && n <= 255));
	assert(self.userId !== peer.userId && [self, peer].every(pin => pin.userId.startsWith("@") && pin.deviceId && pin.ed25519 && pin.curve25519));
	assert(roomId === event.room_id && peer.userId === event.sender && event.type === "m.room.encrypted" && event.event_id.startsWith("$"));
	assert(typeof cipherBase64 === "string" && cipherBase64.length <= 341336 && Buffer.from(cipherBase64, "base64").toString("base64") === cipherBase64);
	gate = "claim";
	const pin = createHash("sha256").update(JSON.stringify([self.userId, self.deviceId, self.ed25519, self.curve25519])).digest("hex");
	verifyClaim("/profiles", { self: pin, peer: peer.deviceId, roomId, eventId: event.event_id, phase: "before" }, "voice");
	gate = "browser";
	assert(readdirSync("/profiles/0").length);
	const { chromium } = createRequire("/app/browser.ts")("playwright");
	const context = await chromium.launchPersistentContext("/profiles/0", { executablePath: "/chrome/chrome-headless-shell", headless: true, serviceWorkers: "block" });
	try {
		const origin = "https://web.fixture.invalid";
		await context.route("**/*", (route: any) => {
			const url = new URL(route.request().url());
			if (url.origin !== origin || !/^\/(assets\/[\w.-]+\.(js|wasm))?$/.test(url.pathname)) return route.abort();
			return route.fulfill({ path: "/harness/dist" + (url.pathname === "/" ? "/index.html" : url.pathname) });
		});
		const page = await context.newPage();
		await page.goto(origin);
		const result = await page.evaluate((data: unknown) => (window as any).diagnose(data), payload);
		if (result.gate) {
			if (["profile", "identity", "ciphertext", "decryption", "sender", "attachment", "decode"].includes(result.gate)) gate = result.gate;
			throw Error();
		}
		gate = "recognition";
		const samples = Int16Array.from(result.pcm);
		let peak = 0, energy = 0;
		for (const sample of samples) { peak = Math.max(peak, Math.abs(sample)); energy += sample * sample; }
		const match = /^(twenty four|twenty five)$/.test(recognize(Buffer.from(samples.buffer)));
		console.log(JSON.stringify({ durationMs: Math.round(samples.length / 16), peak, rms: Math.round(Math.sqrt(energy / samples.length)),
			speechMatch: match, gate: match ? "recognition-passed-downstream-unknown" : "off-vocabulary" }));
	} finally { await context.close(); }
} catch { console.log(JSON.stringify({ gate })); process.exitCode = 2; }
finally { clearTimeout(timer); }
