import assert from "node:assert/strict";
import { once } from "node:events";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { createPiVoice } from "../voice-app/pi-local.ts";
import { fixtureChat } from "./voice-pi-fixture.mjs";

// Exercise the same clean-process boundary as the operator launcher, without model access.
if (process.argv[2] !== "fixture") {
	const installed = existsSync(join(dirname(process.execPath), "../lib/node_modules/@earendil-works/pi-coding-agent/dist/index.js"));
	test("isolated Pi SDK: history, supersession, shutdown and provider guards", { skip: installed ? false : "needs the installed Pi SDK" }, () => {
		const run = spawnSync(process.execPath, [process.argv[1], "fixture"], {
			env: { PATH: process.env.PATH, HOME: "/nonexistent", PI_OFFLINE: "1" }, timeout: 25000, encoding: "utf8",
		});
		assert.equal(run.status, 0, "Isolated fixture failed; run the clean-environment fixture directly for diagnostics");
		assert.match(run.stdout, /all checks passed/);
	});
} else {
	const requests = [];
	let pending;
	let invalid;
	globalThis.fetch = async (url, options) => {
		const response = fixtureChat(url, options);
		const messages = JSON.parse(options.body).messages;
		requests.push(messages);
		if (pending) {
			pending.resolve();
			await once(options.signal, "abort");
			throw new Error("fixture aborted");
		}
		return invalid ?? response;
	};
	const blue = "my favorite color is blue";
	const green = "actually my favorite color is green";
	const recall = "what is my favorite color";
	const said = [];
	let call = await createPiVoice();
	const ask = (text, controller = new AbortController(), deliver = async reply => said.push(reply)) =>
		call.answer(text, controller.signal, deliver);
	try {
		const early = new AbortController();
		const preflight = ask(green, early);
		early.abort();
		await preflight;
		assert.equal(requests.length, 0, "cancelled preflight must not reach HTTP");
		await ask(blue);
		assert.deepEqual(said, ["Your favorite color is blue."]);
		assert.deepEqual(requests[0].map(m => m.role), ["system", "user"]);
		assert(!requests[0][0].content.includes("AGENTS.md"));
		const turn = new AbortController();
		pending = Promise.withResolvers();
		const interrupted = ask(green, turn);
		await pending.promise;
		turn.abort();
		await interrupted;
		pending = undefined;
		assert.equal(said.length, 1);
		const playback = new AbortController();
		await ask(green, playback, async () => playback.abort());
		await ask(recall);
		assert(!requests.at(-1).some(m => m.content === green));
		assert.equal(said.at(-1), "Your favorite color is blue.");
		await ask(green);
		await ask(recall);
		assert.equal(said.at(-1), "Your favorite color is green.");
		assert(requests.at(-1).some(m => m.content === green));
		pending = Promise.withResolvers();
		const disconnected = ask(blue);
		await pending.promise;
		call.close();
		await disconnected;
		pending = undefined;
		const count = requests.length;
		await assert.rejects(ask(recall), /closed/);
		assert.equal(requests.length, count);
		assert.equal(said.length, 4);
		call = await createPiVoice();
		await ask(recall);
		assert.equal(said.at(-1), "I don't know your favorite color.");
		await ask("/reload");
		assert.equal(requests.at(-1).at(-1).content, "/reload");
		for (invalid of [Response.redirect("https://example.invalid"), Response.json({ model: "other", done: true,
			message: { role: "assistant", content: "unexpected" } }), Response.json({ model: "gemma4-e4b-ct-local:latest", done: true,
			message: { role: "assistant", content: "unexpected", tool_calls: [{}] } }), new Response("x".repeat(65537))]) {
			const before = requests.length;
			await assert.rejects(ask("question"));
			assert.equal(requests.length, before + 1);
		}
		assert.equal(said.length, 6);
		console.log("all checks passed");
	} finally { call.close(); }
}
