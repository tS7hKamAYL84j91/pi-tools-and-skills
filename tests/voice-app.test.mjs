import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { installReviewedVoice } from "../extensions/pi-voice/reviewed.ts";
import { setImmediate, setTimeout as wait } from "node:timers/promises";
import test from "node:test";
import { reviewedVoiceBridge } from "../extensions/pi-voice/thread.ts";
import { startVoiceApp } from "../voice-app/index.ts";
import { localSpeech } from "../lib/voice-local.ts";

test("rejects group or world writable local speech engines before opening audio", t => {
	const bundle = mkdtempSync(`${process.cwd()}/.voice-test-`);
	t.after(() => rmSync(bundle, { recursive: true, force: true }));
	for (const name of ["model.bin", "voice.onnx", "voice.onnx.json", "whisper-cli", "piper"]) {
		writeFileSync(`${bundle}/${name}`, "", { mode: 0o700 });
	}
	assert(localSpeech(bundle));
	chmodSync(`${bundle}/whisper-cli`, 0o722);
	assert.throws(() => localSpeech(bundle), /Invalid engine bundle/);
});

test("unclean pi-local launch explains the clean environment before prompting", () => {
	const result = spawnSync(process.execPath, ["voice-app/index.ts", "--pi-local", "/invalid", "/invalid"], {
		env: { PATH: process.env.PATH, HOME: "/nonexistent" }, encoding: "utf8", timeout: 5000,
	});
	assert.equal(result.status, 1);
	assert.match(result.stderr, /env -i PATH=.*PI_OFFLINE=1/);
	assert.doesNotMatch(result.stderr, /Type LISTEN/);
});

test("standalone desktop runs with synthetic PCM, no Pi or Matrix imports", () => {
	const result = spawnSync(process.execPath, ["--input-type=module", "-e", `
		import { registerHooks } from 'node:module';
		registerHooks({ resolve(specifier, context, next) {
			const result = next(specifier, context);
			if (/\\/(extensions|node_modules)\\//.test(result.url)) throw Error('unexpected plug-in');
			return result;
		} });
		const { startVoiceApp } = await import('./voice-app/index.ts');
		const { demo } = await import('./voice-app/demo.ts');
		await demo(startVoiceApp);
	`], { env: { PATH: process.env.PATH }, encoding: "utf8", timeout: 16000 });
	assert.equal(result.status, 0);
	assert.match(result.stdout, /2 turns.*flushed.*shutdown clean/);
});

test("the optional bridge refuses unreviewed speech and binds approval to the original Pi", async () => {
	const hooks = new Map();
	const branch = [];
	const submissions = [];
	const reviews = [];
	const bridge = reviewedVoiceBridge({
		on(name, handler) { hooks.set(name, [...(hooks.get(name) ?? []), handler]); },
		sendUserMessage(prompt, options) { submissions.push({ prompt, options }); },
	});
	const ctx = {
		hasUI: true, isProjectTrusted: () => true, isIdle: () => true, hasPendingMessages: () => false,
		model: { provider: "fixture", id: "one" }, ui: { confirm: async () => reviews.shift() },
		sessionManager: { getSessionId: () => "one", getLeafId: () => branch.at(-1)?.id ?? null, getBranch: () => branch },
	};
	const emit = name => { for (const fn of hooks.get(name)) fn({ aborted: false }, ctx); };
	const port = bridge(ctx);
	const spoken = [];
	const ask = () => port.reasoning.answer("/example", new AbortController().signal, async text => spoken.push(text));
	reviews.push(false, true);
	await ask();
	assert.equal(submissions.length, 0);
	const pending = ask();
	await setImmediate();
	assert.equal(submissions.length, 1);
	const [{ prompt, options }] = submissions;
	assert.match(prompt, /^\[Desktop voice [\da-f-]+\]\n\/example$/);
	assert.equal(options.expandPromptTemplates, false);
	branch.push({ id: "s", type: "message", message: { role: "system" } },
		{ id: "q", type: "message", message: { role: "user", content: prompt } },
		{ id: "a", type: "message", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "yes" }] } });
	emit("agent_settled");
	await pending;
	assert.deepEqual(spoken, ["yes"]);
	reviews.push(true);
	const stale = ask();
	emit("session_tree");
	await stale;
	assert.equal(submissions.length, 1);
	assert.equal(port.current(), false);
	assert.throws(() => startVoiceApp("invalid", port), { name: "AbortError" });
});

for (const change of ["foreign input", "context edit", "missing leaf", "session change", "abort", "navigation", "stop"]) {
	test(`a superseded Pi turn cannot adopt a new route after ${change}`, async () => {
		const hooks = new Map(), branch = [{ id: "origin", type: "custom" }];
		let session = "one", submitted, spoken = false;
		const ctx = {
			hasUI: true, isProjectTrusted: () => true, isIdle: () => true, hasPendingMessages: () => false,
			model: { provider: "fixture", id: "one" }, ui: { confirm: async () => true },
			sessionManager: { getSessionId: () => session, getLeafId: () => branch.at(-1)?.id ?? null, getBranch: () => branch },
		};
		const port = reviewedVoiceBridge({
			on(name, fn) { hooks.set(name, [...(hooks.get(name) ?? []), fn]); },
			sendUserMessage(content) { submitted = content; },
		})(ctx);
		const turn = new AbortController();
		const work = port.reasoning.answer("question", turn.signal, () => { spoken = true; });
		await setImmediate();
		assert(submitted);
		turn.abort(); // interruption before Pi appends the approved input
		assert(port.current());
		branch.push({ id: "q", type: "message", message: { role: "user", content: submitted } });
		assert(port.current());
		if (change === "foreign input") branch.push({ id: "other", type: "message", message: { role: "user", content: "other" } });
		if (change === "context edit") branch.push({ id: "edit", type: "context_edit", targetId: "q",
			replacement: { type: "message", message: { role: "user", content: "other" } } });
		if (change === "missing leaf") branch.shift();
		if (change === "session change") session = "two";
		if (change === "navigation") for (const fn of hooks.get("session_tree")) fn({}, ctx);
		if (change === "stop") port.reasoning.close();
		if (change !== "abort") assert(!port.current());
		branch.push({ id: "a", type: "message", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "stale" }] } });
		for (const fn of hooks.get("agent_settled")) fn({ aborted: change === "abort" }, ctx);
		await work;
		assert(!port.current());
		assert(!spoken);
	});
}

async function until(predicate) {
	for (let i = 0; i < 300; i++) {
		if (predicate()) return;
		await wait(5);
	}
	assert.fail("voice fixture did not reach expected state");
}

async function desktopRelay(t) {
	const child = spawn("python3", ["-IB", "scripts/voice-stdio.py"], { env: {}, timeout: 8000 });
	t.after(() => { if (child.exitCode === null) child.kill(); });
	const exit = once(child, "exit");
	const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
	const receive = async () => JSON.parse((await lines.next()).value);
	const send = frame => child.stdin.write(`${JSON.stringify(frame)}\n`);
	const { path } = await receive();
	return { path, send, receive, exit };
}

test("one reviewed connection survives delayed Pi, multiple corrections, interrupted synthesis and playback", async t => {
	const { path, send, receive, exit } = await desktopRelay(t);
	const branch = [], reviews = [], submitted = [], synthesized = [], hooks = new Map();
	let busy = false, checks = 0, clock = 0;
	const ctx = {
		hasUI: true, isProjectTrusted: () => true, isIdle: () => !busy, hasPendingMessages: () => false,
		model: { provider: "fixture", id: "one" },
		ui: { confirm: (_title, body) => new Promise(resolve => reviews.push({ body, resolve })) },
		sessionManager: { getSessionId: () => "one", getLeafId: () => branch.at(-1)?.id ?? null,
			getBranch() { checks++; return branch; } },
	};
	const port = reviewedVoiceBridge({
		on(name, handler) { hooks.set(name, [...(hooks.get(name) ?? []), handler]); },
		sendUserMessage(content) {
			busy = true;
			submitted.push(content.split("\n").at(-1));
			branch.push({ id: `q${submitted.length}`, type: "message", message: { role: "user", content } });
		},
	})(ctx);
	function settle(text) {
		busy = false;
		branch.push({ id: `a${submitted.length}`, type: "message", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text }] } });
		for (const fn of hooks.get("agent_settled")) fn({ aborted: false }, ctx);
	}
	const app = startVoiceApp(path, { ...port, speech: {
		async transcribe(pcm) { return `phrase ${Math.max(...pcm)}`; },
		async synthesize(text, signal) {
			synthesized.push(text);
			if (text === "slow") await once(signal, "abort");
			return Buffer.from(text.padEnd(8));
		},
	} });
	t.after(app.stop);
	assert.equal((await receive()).type, "hello");
	send({ type: "ready", version: 1 });
	const mic = await receive();
	function say(value) {
		for (let i = 0; i < 58; i++) {
			clock += 20;
			send({ type: "mic", id: mic.id, at: clock, pcm: Buffer.alloc(640, i < 16 ? value : 0).toString("base64") });
		}
	}
	async function approve(value) {
		await until(() => reviews.length);
		assert.equal(reviews.length, 1);
		assert(!busy);
		const review = reviews.shift();
		assert(review.body.endsWith(`"phrase ${value}"`));
		review.resolve(true);
		await until(() => busy);
	}
	async function playback(text) {
		settle(text);
		const output = await receive();
		assert.equal(output.type, "play");
		assert.equal(Buffer.from(output.pcm, "base64").toString().trim(), text);
		return output.id;
	}
	say(8);
	await approve(8);
	const before = checks;
	say(9); say(10);
	await until(() => checks >= before + 2);
	assert(busy && !app.isIdle());
	assert.equal(reviews.length, 0);
	assert.deepEqual(submitted, ["phrase 8"]);
	settle("stale");
	await approve(10);
	assert.deepEqual(synthesized, []);
	settle("slow");
	await until(() => synthesized.length === 1);
	say(11);
	await approve(11);
	const old = await playback("audible");
	say(12);
	assert.deepEqual(await receive(), { type: "pause", id: old });
	assert.deepEqual(await receive(), { type: "flush", id: old });
	assert.equal(reviews.length, 0);
	send({ type: "flushed", id: old, at: clock });
	await approve(12);
	const corrected = await playback("new");
	send({ type: "progress", id: corrected, index: 0, at: clock });
	say(13);
	await approve(13);
	const normal = await playback("normal");
	send({ type: "progress", id: normal, index: 0, at: clock });
	assert.deepEqual(submitted, [8, 10, 11, 12, 13].map(n => `phrase ${n}`));
	assert.deepEqual(synthesized, ["slow", "audible", "new", "normal"]);
	assert.equal(app.isIdle(), false);
	app.stop();
	assert.equal((await exit)[0], 0);
	assert(app.isIdle());
});

for (const end of ["stop", "session_tree", "agent_settled"]) {
	test(`opt-in desktop binding: pinned review, two turns and teardown on ${end}`, async t => {
		const bundle = mkdtempSync(`${process.cwd()}/.voice-test-`);
		t.after(() => rmSync(bundle, { recursive: true, force: true }));
		for (const name of ["voice.onnx", "voice.onnx.json", "model.bin"]) writeFileSync(`${bundle}/${name}`, "", { mode: 0o600 });
		writeFileSync(`${bundle}/whisper-cli`, '#!/bin/sh\n/usr/bin/cat >/dev/null\necho question\n', { mode: 0o700 });
		writeFileSync(`${bundle}/piper`, '#!/bin/sh\nread -r text\ntest "$text" = answer || exit 1\nprintf AB\n', { mode: 0o700 });
		const { path, send, receive, exit } = await desktopRelay(t);
		let id = "wrong";
		const branch = [], reviews = [], hooks = new Map();
		const ctx = {
			mode: "tui", hasUI: true, isProjectTrusted: () => true, isIdle: () => true, hasPendingMessages: () => false,
			model: { provider: "fixture", id: "one" }, ui: { notify() {}, confirm: async () => reviews.shift() },
			sessionManager: { getSessionId: () => id, getLeafId: () => branch.at(-1)?.id ?? null, getBranch: () => branch },
		};
		let command;
		const emit = (name, aborted = false) => { for (const fn of hooks.get(name)) fn({ aborted }, ctx); };
		installReviewedVoice({
			on(name, fn) { hooks.set(name, [...(hooks.get(name) ?? []), fn]); },
			registerCommand(name, spec) { assert.equal(name, "desktop-voice"); command = args => spec.handler(args, ctx); },
			sendUserMessage(prompt, options) {
				assert.equal(options.expandPromptTemplates, false);
				assert.match(prompt, /\nquestion$/);
				branch.push({ id: `q${branch.length}`, type: "message", message: { role: "user", content: prompt } },
					{ id: `a${branch.length}`, type: "message", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "answer" }] } });
				queueMicrotask(() => emit("agent_settled"));
			},
		}, { sessionId: "one", bundle });
		reviews.push(false, true, true, true);
		await command(path);
		assert.equal(reviews.length, 4);
		id = "one";
		await command(path);
		assert(!existsSync(`${path}/claimed`));
		await command(path);
		assert.equal((await receive()).type, "hello");
		send({ type: "ready", version: 1 });
		const mic = await receive();
		assert(mic.continuous);
		for (let turn = 1; turn <= 2; turn++) {
			for (let i = 0; i < 46; i++) send({ type: "mic", id: mic.id, at: turn * 1000 + i * 20,
				pcm: Buffer.alloc(640, i < 4 ? 8 : 0).toString("base64") });
			const output = await receive();
			assert.equal(output.pcm, "QUI=");
			assert.equal(branch.length, turn * 2);
			assert.equal(reviews.length, 2 - turn);
			send({ type: "progress", id: output.id, index: 0, at: turn * 1000 + 950 });
		}
		if (end === "stop") await command("stop"); else emit(end, true);
		assert.equal((await exit)[0], 0);
		assert(!existsSync(path));
	});
}
