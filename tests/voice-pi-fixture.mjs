// Test entry only. Replaces HTTP before the installed Pi SDK is loaded; never falls through to a model.
import assert from "node:assert/strict";
import { startVoiceApp } from "../lib/voice-app.ts";
import { launchLocal } from "../voice-app/local.ts";
import { VOICE_MODEL } from "../voice-app/pi-local.ts";

const declaration = /my favou?rite colou?r is (blue|green)\b/i;

export function fixtureChat(url, options, diagnosticTurn) {
	assert.equal(url, "http://127.0.0.1:11434/api/chat");
	assert.equal(options.method, "POST");
	assert.equal(options.redirect, "error");
	assert.deepEqual(options.headers, { "Content-Type": "application/json" });
	const body = JSON.parse(options.body);
	assert.equal(body.model, "gemma4-e4b-ct-local:latest");
	assert.deepEqual(body.options, { num_gpu: 0, num_thread: 4, num_ctx: 2048, num_predict: 48 });
	assert.equal(body.keep_alive, "10s");
	assert.equal(body.stream, false);
	assert.equal(body.think, false);
	assert(!body.tools);
	const { messages } = body;
	assert.equal(messages[0].role, "system");
	assert.equal(messages.at(-1).role, "user");
	const users = messages.filter(m => m.role === "user");
	const colors = users.map(m => declaration.exec(m.content)?.[1]).filter(Boolean);
	if (diagnosticTurn) {
		const text = users.at(-1).content;
		const tokens = text.toLowerCase().match(/[a-z]+/g) ?? [];
		const known = new Set(["my", "favorite", "favourite", "color", "colour", "is", "blue", "green", "actually", "what"]);
		const pattern = tokens.slice(0, 12).map(word => known.has(word) ? word : "?").join(" ");
		console.error(`fixture turn=${diagnosticTurn} prior=${users.length - 1} match=${declaration.test(text)} pattern=${pattern} answer=${colors.at(-1) ?? "unknown"}`);
	}
	const content = colors.length ? `Your favorite color is ${colors.at(-1).toLowerCase()}.` : "I don't know your favorite color.";
	return Response.json({ model: VOICE_MODEL, done: true, message: { role: "assistant", content } });
}

if (import.meta.main) {
	const [bundle, directory] = process.argv.slice(2);
	const diagnose = process.argv[4] === "--diagnose";
	assert(bundle && directory && process.argv.length === (diagnose ? 5 : 4), "Expected <bundle> <desktop-dir> [--diagnose]");
	let turn = 0;
	globalThis.fetch = async (url, options) => fixtureChat(url, options, diagnose ? ++turn : undefined);
	console.error("OFFLINE FIXTURE: simulated desktop and deterministic replies only. No model request.");
	await launchLocal(startVoiceApp, bundle, directory, "--pi-local");
}
