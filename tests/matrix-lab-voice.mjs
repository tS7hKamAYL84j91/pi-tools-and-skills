// Opt-in disposable owner + RTC exercise. Never targets an existing Pi session.
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { access, mkdtemp, rm } from "node:fs/promises";
import { constants } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { createInterface } from "node:readline";
import { setTimeout as wait } from "node:timers/promises";
import { promisify } from "node:util";
import { loadMatrixLab } from "./matrix-lab-config.mjs";

const exec = promisify(execFile);
const readonly = { HOME: "/nonexistent", PATH: "/usr/bin:/bin", OMP_NUM_THREADS: "1", OPENBLAS_NUM_THREADS: "1",
	CUDA_VISIBLE_DEVICES: "", SSL_CERT_FILE: "/lab/ca.pem", REQUESTS_CA_BUNDLE: "/lab/ca.pem" };
const line = "The lab reply is green.";
const authenticated = process.argv[2] === "--authenticated";
const expectedSpeech = /^(?:my )?favorite color is blue[.!]?$/i;
const rtcPython = "/rtc-venv/bin/python3", pipecatPython = "/pipecat-venv/bin/python", drainCheck = "/lab-bin/broker-drained";
const sdkRoot = "/lab/pi-sdk", issuerPackages = "/issuer-venv/lib/python3.12/site-packages";

async function until(check, ms, advance = () => wait(50)) {
	const deadline = performance.now() + ms;
	while (!check()) {
		assert(performance.now() < deadline, "lab transition did not settle");
		await advance();
	}
}

function captureFlags(stdout) {
	const fields = /^captured_ms=(\d{1,6}) segment_start_ms=(\d{1,6}) segment_ms=(\d{1,6}) reply=([01]) green=([01]) full_match=([01]) segment_match=([01])\s*$/.exec(stdout ?? "");
	if (fields) return { capturedMs: Number(fields[1]), segmentStartMs: Number(fields[2]), segmentMs: Number(fields[3]),
		replyWord: fields[4] === "1", greenWord: fields[5] === "1", fullMatch: fields[6] === "1", segmentMatch: fields[7] === "1" };
}

let phase = "load synthetic descriptor", lab, rtcClosed = false;
try {
	assert(process.argv.length === (authenticated ? 3 : 2));
	lab = await loadMatrixLab();
	phase = "check disposable caller, runtime and teardown proof mounts";
	for (const bin of [rtcPython, pipecatPython, drainCheck]) {
		await access(bin, constants.X_OK);
	}
	for (const file of ["/pilot/lab_voice_caller.py", "/fixtures/caller_48k.wav", join(sdkRoot, "dist/index.js"), issuerPackages]) {
		await access(file, constants.R_OK);
	}
	const { createClient } = await import("matrix-js-sdk");
	const { silenceSdkGlobalLogger } = await import("../extensions/pi-matrix/js-sdk-adapter.ts");
	const { installMatrixVoiceOwner } = await import("../voice-app/matrix-owner.ts");
	// nosemgrep: tspi-unsafe-eval-typescript -- fixed read-only lab mount, independent of the descriptor.
	const sdk = await import(pathToFileURL(join(sdkRoot, "dist/index.js")).href);
	// nosemgrep: tspi-unsafe-eval-typescript -- use that same fixed SDK's nested dependency.
	const ai = await import(pathToFileURL(join(sdkRoot, "node_modules/@earendil-works/pi-ai/dist/index.js")).href);
	await silenceSdkGlobalLogger();

	const faux = ai.fauxProvider({ provider: "labfixture", api: "labfixture", models: [{ id: "offline" }], tokensPerSecond: 10000 });
	faux.setResponses([ai.fauxAssistantMessage("Seeded."), ai.fauxAssistantMessage(line)]);
	const runtime = await sdk.ModelRuntime.create({ credentials: new ai.InMemoryCredentialStore(), modelsPath: null, allowModelNetwork: false, refreshOnCreate: false });
	runtime.registerNativeProvider(faux.provider);
	const workspace = "/nonexistent";
	const sessionManager = sdk.SessionManager.inMemory(workspace);
	const extensionRuntime = sdk.createExtensionRuntime();
	const { session } = await sdk.createAgentSession({
		cwd: workspace, agentDir: workspace, modelRuntime: runtime, sessionManager, model: faux.getModel(),
		tools: [], noTools: "all", thinkingLevel: "off",
		settingsManager: sdk.SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false }, cacheWarming: "off" }),
		resourceLoader: {
			getExtensions: () => ({ extensions: [], errors: [], runtime: extensionRuntime }), getSkills: () => ({ skills: [], diagnostics: [] }),
			getPrompts: () => ({ prompts: [], diagnostics: [] }), getThemes: () => ({ themes: [], diagnostics: [] }),
			getAgentsFiles: () => ({ agentsFiles: [] }), getSystemPrompt: () => "Synthetic lab only", getSystemPromptSource: () => undefined,
			getAppendSystemPrompt: () => [], getAppendSystemPromptSources: () => [], extendResources() {}, async reload() {},
		},
	});
	const scratch = await mkdtemp("/tmp/matrix-lab-voice-");
	const recording = join(scratch, "lead.wav");
	const stop = new AbortController();
	const hooks = new Map();
	const seed = "fixture marker";
	const sessionId = sessionManager.getSessionId();
	let command, caller, exited, submitted, approved = 0, rejectedDispatch = false, ended = false, turnProved = false;
	const ctx = { cwd: workspace, mode: "tui", hasUI: true, model: session.model, sessionManager,
		isIdle: () => session.isIdle, hasPendingMessages: () => false, isProjectTrusted: () => true,
		ui: { notify() {}, async confirm(title, body) {
			if (title === (authenticated ? "Arm authenticated Jim Matrix voice without per-turn review?" : "Arm reviewed Matrix voice?")) return true;
			if (authenticated || title !== "Send to this Pi conversation and read the reply aloud?") return false;
			const transcript = JSON.parse(body.split("\n").at(-1));
			if (typeof transcript !== "string" || !expectedSpeech.test(transcript) || approved) return false;
			approved++;
			return true;
		} } };
	const pi = {
		on(name, fn) { hooks.set(name, [...(hooks.get(name) ?? []), fn]); },
		registerCommand(name, spec) { assert.equal(name, "matrix-voice"); command = spec.handler; },
		sendUserMessage(text, options) {
			const valid = options.expandPromptTemplates === false && approved === (authenticated ? 0 : 1) && !submitted &&
				sessionManager.getSessionId() === sessionId && expectedSpeech.test(text.split("\n").at(-1));
			rejectedDispatch ||= !valid;
			assert(valid);
			submitted = session.prompt(text, { ...options, source: "extension" });
			void submitted.catch(() => stop.abort());
		},
	};
	session.subscribe(event => { for (const fn of hooks.get(event.type) ?? []) fn(event, ctx); });
	const owner = installMatrixVoiceOwner(pi, {
		workspace, sessionId, roomId: lab.room_id, homeserver: lab.homeserver, sfuUrl: lab.sfu_url,
		leaseSocket: lab.lease_socket, operatorMxid: lab.caller.user_id, operatorDeviceId: lab.caller.device_id,
		botMxid: lab.lead_voice.user_id, voiceDeviceId: lab.lead_voice.device_id,
		...(authenticated ? { authenticatedSpeech: { policy: "matrix-jim-v1", operatorMxid: lab.caller.user_id, roomId: lab.room_id, sessionId } } : {}),
		participant: { python: rtcPython, script: "/repo/voice-app/matrix_participant.py" },
		pipeline: { python: pipecatPython, script: "/repo/voice-app/matrix_pipeline.py", bundle: "/engines" },
		admission: { current: () => !stop.signal.aborted, signal: stop.signal },
		async readAuthorization(signal) { return signal.aborted ? undefined : lab.lead_voice.access_token; },
		async brokerDrained() {
			try { await exec(drainCheck, [], { env: readonly, timeout: 3000, maxBuffer: 2048 }); return true; }
			catch { return false; }
		},
	});
	let teardownError;
	try {
		phase = "arm disposable originating owner";
		assert(!session.getAllTools().length && !sessionManager.getSessionFile());
		await session.prompt(seed, { expandPromptTemplates: false });
		await command("start", ctx);
		assert(owner.status().armed);
		const quiet = { trace() {}, debug() {}, info() {}, log() {}, warn() {}, error() {}, getChild() { return this; } };
		const sender = createClient({ baseUrl: lab.homeserver, accessToken: lab.caller.access_token,
			userId: lab.caller.user_id, deviceId: lab.caller.device_id, logger: quiet, localTimeoutMs: 4000 });
		await until(() => owner.status().ready, 12000, async () => {
			await sender.sendEvent(lab.room_id, "m.room.message", { msgtype: "m.text", body: "synthetic sync wake" });
			await wait(300);
		});

		phase = "ring, publish synthetic speech and deliver in same disposable Pi";
		caller = spawn(rtcPython, ["-B", "/pilot/lab_voice_caller.py", "--env", "/lab/lab-env.json", "--ca", "/lab/ca.pem",
			"--wav", "/fixtures/caller_48k.wav", "--record", recording], { env: { ...readonly, PYTHONPATH: issuerPackages }, stdio: ["pipe", "pipe", "ignore"], timeout: 55000 });
		caller.stdin.on("error", () => {});
		exited = new Promise(resolve => { caller.on("error", () => resolve(-1)); caller.on("close", resolve); });
		let received = 0, snapshots = 0, ringing = false;
		createInterface({ input: caller.stdout }).on("line", text => {
			try {
				if (text.length > 1024) return;
				const event = JSON.parse(text);
				if (event.type === "ringing" && event.roomId === lab.room_id) ringing = true;
				if (event.type === "received" && Number.isSafeInteger(event.frames)) received = event.frames;
				if (event.type === "snapshot" && Number.isSafeInteger(event.frames)) snapshots++;
				if (event.type === "ended") ended = true;
			} catch { /* Do not log child input or errors. */ }
		});
		await until(() => ringing && submitted, 28000);
		const beforeReply = received;
		await submitted;
		assert.equal(sessionManager.getSessionId(), sessionId);
		const users = session.messages.filter(message => message.role === "user").map(message => message.content[0]?.text);
		const tag = authenticated ? "[Authenticated Jim Matrix voice " : "[Desktop voice ";
		assert(users.length === 2 && users[0] === seed && users[1]?.startsWith(tag) && expectedSpeech.test(users[1].split("\n").at(-1)));
		assert.equal(session.getLastAssistantText(), line);
		phase = "wait for receiver frames after the Pi submission";
		await until(() => received >= Math.max(50, beforeReply + 25), 10000);
		phase = "decode live receiver snapshots and reject cue-only evidence";
		let decoded = false;
		let reason = "snapshot did not contain the expected reply";
		let lastCapture;
		for (let attempt = 0; attempt < 3; attempt++) {
			const before = snapshots;
			caller.stdin.write('{"type":"snapshot"}\n');
			await until(() => snapshots > before, 3000);
			try {
				const { stdout } = await exec(pipecatPython, ["-IB", "/repo/tests/matrix-lab-verify.py", recording],
					{ env: { ...readonly, PI_MATRIX_LAB_ONLY: "1" }, timeout: 10000, maxBuffer: 2048 });
				lastCapture = captureFlags(stdout);
				assert(lastCapture?.segmentMatch === true);
				decoded = true;
				break;
			} catch (error) {
				reason = { 2: "invalid WAV", 3: "no post-cue speech energy", 4: "local STT engine failed", 5: "reply mismatch" }[error.code] ?? "verifier unavailable";
				if (error.code === 5) lastCapture = captureFlags(error.stdout);
				if (error.code !== 3 && error.code !== 5) break;
				await wait(1000);
			}
		}
		if (lastCapture) console.log("Synthetic receiver decode flags:", JSON.stringify(lastCapture));
		if (!decoded) {
			phase += ` (${reason})`;
			throw new Error();
		}
		turnProved = true;
	} finally {
		const state = owner.status();
		if (turnProved) phase = "hang up and verify independent teardown";
		try {
			let exitCode;
			try {
				if (caller) {
					if (!caller.stdin.destroyed && !caller.stdin.writableEnded) caller.stdin.end('{"type":"hangup"}\n');
					exitCode = await exited;
				}
			} finally {
				// A failed decode is still an owned call. Keep the SDK available to observe leave.
				owner.disarm();
				await until(() => owner.status().safeToClose, 16000);
				rtcClosed = await owner.unload() && !owner.status().sdkOwned;
				assert(rtcClosed);
			}
			if (turnProved) assert(exitCode === 0 && ended && !rejectedDispatch);
		} catch (error) {
			if (turnProved) teardownError = error;
			else console.error("Synthetic voice teardown unconfirmed");
		} finally {
			session.dispose();
			await rm(scratch, { recursive: true, force: true });
			if (!turnProved && state.armed) console.error(`Matrix voice lab last stage: ${state.lastRingStage}`);
		}
	}
	if (teardownError) throw teardownError;
	phase = "verify no SDK requests after unload";
	await lab.finish({ rtcClosed });
	lab = undefined;
	console.log(`PASS Matrix voice lab: one ${authenticated ? "authenticated (no per-turn confirmation)" : "reviewed"} spoken input in same Pi, receiver decoded synthetic reply, owned leave confirmed`);
} catch {
	console.error(`FAIL Matrix voice lab: ${phase}`);
	process.exitCode = 1;
	if (lab) await lab.finish({ rtcClosed }).catch(() => {});
}
