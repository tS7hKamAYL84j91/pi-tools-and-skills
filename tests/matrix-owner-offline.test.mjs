import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";

registerHooks({ resolve(s, ctx, next) {
	return next(ctx.parentURL?.endsWith(".ts") && s.startsWith(".") && s.endsWith(".js") ? `${s.slice(0, -3)}.ts` : s, ctx);
} });
globalThis.fetch = async () => { throw new Error("offline"); };
const { installMatrixVoiceOwner } = await import("../voice-app/matrix-owner.ts");
const { reserveVoiceDevice } = await import("../extensions/pi-matrix/voice-runtime.ts");

function fixture(authenticatedSpeech, pinModel = true) {
	const controller = new AbortController();
	const model = { provider: "openai", id: "fixture-only", api: "openai-responses", baseUrl: "https://example.invalid", requestUrl: "https://example.invalid/responses" };
	let enabled = false, command;
	const counts = { confirm: 0, custody: 0, drain: 0 };
	const titles = [];
	const hooks = new Map();
	const ctx = { mode: "tui", hasUI: true, model: { ...model }, cwd: "/nonexistent", isProjectTrusted: () => true,
		isIdle: () => true, hasPendingMessages: () => false, sessionManager: { getSessionId: () => "fixture" },
		ui: { notify() {}, confirm: async title => { titles.push(title); counts.confirm++; return false; } } };
	const owner = installMatrixVoiceOwner({ on(k, fn) { hooks.set(k, [...(hooks.get(k) ?? []), fn]); }, registerCommand(name, spec) {
		assert.equal(name, "matrix-voice"); command = args => spec.handler(args, ctx);
	} }, {
		workspace: ctx.cwd, sessionId: "fixture", ...(pinModel ? { model } : {}), authenticatedSpeech, homeserver: "https://hs.invalid", roomId: "!private:example.invalid",
		operatorMxid: "@caller:example.invalid", botMxid: "@voice:example.invalid", voiceDeviceId: "fixture-device",
		sfuUrl: "wss://sfu.invalid", leaseSocket: "/nonexistent/lease.sock",
		pipeline: { python: "/nonexistent/python", script: "/nonexistent/pipe.py", bundle: "/nonexistent/engines" },
		participant: { python: "/nonexistent/python", script: "/nonexistent/media.py" },
		admission: { signal: controller.signal, current: () => enabled },
		async readAuthorization() { counts.custody++; throw new Error("should never run"); },
		async brokerDrained() { counts.drain++; return false; },
	});
	return { owner, counts, titles, hooks, command, controller, ctx, enable() { enabled = true; } };
}

test("closed staging, wrong origin, denied consent and disarm never acquire a credential or open a client", async () => {
	const { owner, counts, command, ctx, enable } = fixture();
	assert(!owner.status().armed && !owner.status().ready && !owner.status().sdkOwned);
	assert.equal(owner.status().lastRingStage, "none");
	await command("status"); await command("start");
	enable();
	ctx.sessionManager.getSessionId = () => "other";
	await command("start");
	ctx.sessionManager.getSessionId = () => "fixture";
	ctx.mode = "rpc";
	await command("start");
	ctx.mode = "tui";
	assert.equal(counts.confirm, 0);
	await command("start");
	await command("stop");
	assert(await owner.unload());
	await command("start");
	assert.equal(counts.confirm, 2);
	owner.disarm();
	await command("start");
	assert.deepEqual(counts, { confirm: 2, custody: 0, drain: 0 });
	assert(owner.status().disarmed && owner.status().mediaIdle && owner.status().safeToClose);
	assert(await owner.unload());
});

test("authenticated speech requires exact secondary pins and distinct owner consent before any custody", async () => {
	const pin = { policy: "matrix-jim-v1", sessionId: "fixture", operatorMxid: "@caller:example.invalid", roomId: "!private:example.invalid" };
	for (const key of Object.keys(pin)) assert.throws(() => fixture({ ...pin, [key]: "wrong" }), /Mismatched/);
	const f = fixture(pin);
	assert(f.owner.status().authenticatedSpeech);
	assert(!fixture().owner.status().authenticatedSpeech);
	f.enable(); await f.command("start");
	assert.match(f.titles[0], /without per-turn review/);
	assert.equal(f.counts.custody, 0);
	assert(!f.owner.status().armed);
});

test("omitting model does not disarm on model_select and allows model changes", async () => {
	const pinned = fixture(undefined, true);
	assert((pinned.hooks.get("model_select")?.length ?? 0) > 0);
	for (const fn of pinned.hooks.get("model_select") ?? []) fn();
	assert(pinned.owner.status().disarmed);

	const unpinned = fixture(undefined, false);
	assert.equal(unpinned.hooks.get("model_select")?.length ?? 0, 0);
	unpinned.enable();
	for (const bad of [undefined, { provider: "virtual", id: "v", api: "pi-virtual" }]) {
		unpinned.ctx.model = bad;
		await unpinned.command("start");
	}
	assert.deepEqual(unpinned.counts, { confirm: 0, custody: 0, drain: 0 });
	unpinned.ctx.model = { provider: "google", id: "gemini-4-neon", api: "google-generative-ai", baseUrl: "https://other.invalid" };
	await unpinned.command("start");
	assert.equal(unpinned.counts.confirm, 1);
	assert(!unpinned.owner.status().disarmed);
	assert.equal(unpinned.counts.custody, 0);
});

test("private owner reservation is exclusive across wrappers and devices", () => {
	const owner = {}, release = reserveVoiceDevice(owner, "@voice:example.invalid", "one");
	assert(release);
	assert(!reserveVoiceDevice({}, "@voice:example.invalid", "one"));
	assert(!reserveVoiceDevice(owner, "@voice:example.invalid", "two"));
	release();
	const next = reserveVoiceDevice(owner, "@voice:example.invalid", "one");
	assert(next);
	release();
	assert(!reserveVoiceDevice({}, "@voice:example.invalid", "one"));
	next();
});
