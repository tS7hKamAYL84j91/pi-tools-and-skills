import test from "node:test";
import assert from "node:assert/strict";
import { setImmediate as tick } from "node:timers/promises";
import { reviewedTurnPort } from "../extensions/pi-voice/turn-port.ts";

function fixture(options) {
	const branch = [{ type: "custom", id: "root" }], prompts = [], reviews = [], hooks = new Map();
	const owner = new AbortController();
	const flags = { authenticated: true, idle: true, trusted: true, queued: false, id: "original" };
	const route = { sessionId: "original", routeId: "verified-fixture", authenticated: () => flags.authenticated, signal: owner.signal };
	const ctx = { mode: "tui", hasUI: true, model: { id: "fixture", provider: "test" }, isIdle: () => flags.idle,
		isProjectTrusted: () => flags.trusted, hasPendingMessages: () => flags.queued,
		ui: { confirm: (_title, body) => new Promise(resolve => reviews.push({ body, resolve })) },
		sessionManager: { getSessionId: () => flags.id, getBranch: () => branch, getLeafId: () => branch.at(-1).id } };
	const open = reviewedTurnPort({
		on(k, f) { hooks.set(k, [...(hooks.get(k) ?? []), f]); },
		sendUserMessage(content, opts) {
			assert.equal(opts.expandPromptTemplates, false);
			prompts.push(content);
			flags.idle = false;
			branch.push({ id: `u${prompts.length}`, type: "message", message: { role: "user", content } });
		},
	}, options);
	const emit = name => { for (const fn of hooks.get(name)) fn({ aborted: false }, ctx); };
	function settle() {
		branch.push({ id: `a${prompts.length}`, type: "message", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "answer" }] } });
		flags.idle = true;
		emit("agent_settled");
	}
	return { branch, prompts, reviews, owner, flags, ctx, open: authority => open(ctx, route, authority), emit, settle };
}

test("single authenticated route and exact monotonically increasing call/turn identity", async () => {
	const f = fixture();
	for (const key of ["authenticated", "idle", "trusted", "queued", "id"]) {
		const old = f.flags[key];
		f.flags[key] = !old;
		assert.throws(f.open);
		f.flags[key] = old;
	}
	const call = f.open();
	assert.throws(f.open);
	assert.equal(call.origin.leaf, "root");
	const turn = { callId: call.origin.callId, turnId: 1 };
	assert(!call.start({ ...turn, callId: "other" }));
	assert(!call.start({ ...turn, turnId: 2 }));
	assert(call.start(turn));
	assert(!call.start(turn));
	const denied = call.review({ ...turn, approval: "approved" }, "/reload");
	await tick();
	assert.equal(f.prompts.length, 0);
	f.reviews.shift().resolve(false);
	assert.equal(await denied, undefined);
	assert(!call.delivery(turn, "delivered"));
	call.close();
	assert(!call.start({ ...turn, turnId: 2 }));
	const next = f.open();
	assert.notEqual(next.origin.callId, turn.callId);
	assert(!next.start(turn));
	next.close();
});

for (const fault of ["branch", "session", "busy", "queued", "untrusted", "revoked", "disconnect", "tree"]) {
	test(`nothing submitted after ${fault} during review`, async () => {
		const f = fixture(), call = f.open(), turn = { callId: call.origin.callId, turnId: 1 };
		call.start(turn);
		const pending = call.review(turn, "question");
		await tick();
		if (fault === "branch") f.branch.push({ type: "custom", id: "elsewhere" });
		if (fault === "session") f.flags.id = "other";
		if (fault === "busy") f.flags.idle = false;
		if (fault === "queued") f.flags.queued = true;
		if (fault === "untrusted") f.flags.trusted = false;
		if (fault === "revoked") f.flags.authenticated = false;
		if (fault === "disconnect") f.owner.abort();
		if (fault === "tree") f.emit("session_tree");
		f.reviews.shift().resolve(true);
		assert.equal(await pending, undefined);
		assert.equal(f.prompts.length, 0);
		call.close();
	});
}

for (const change of ["revocation", "branch", "busy", "queue", "new session", "model", "disconnect", "lost admission"]) {
	test(`authenticated origin rejects ${change} before dispatch`, async () => {
		const f = fixture();
		let allowed = true;
		const port = f.open({ current: () => allowed });
		const turn = { callId: port.origin.callId, turnId: 1 };
		assert(port.start(turn));
		const reply = port.review(turn, "question");
		if (change === "revocation") allowed = false;
		if (change === "branch") f.branch.push({ type: "custom", id: "elsewhere" });
		if (change === "busy") f.flags.idle = false;
		if (change === "queue") f.flags.queued = true;
		if (change === "new session") f.flags.id = "elsewhere";
		if (change === "model") f.ctx.model.id = "elsewhere";
		if (change === "disconnect") f.owner.abort();
		if (change === "lost admission") f.flags.authenticated = false;
		assert.equal(await reply, undefined);
		assert.equal(f.reviews.length + f.prompts.length, 0);
		assert(!port.delivery(turn, "local-drained"));
		port.close();
	});
}

test("authenticated Jim speech uses ordinary tagged user input, never tool grants or slash dispatch", async () => {
	const f = fixture();
	const port = f.open({ current: () => true });
	const turn = { callId: port.origin.callId, turnId: 1 };
	assert(port.start(turn));
	const answer = port.review(turn, "/example");
	await tick();
	assert.equal(f.reviews.length, 0);
	assert.match(f.prompts[0], /^\[Authenticated Jim Matrix voice [a-f\d-]+; normal action-specific approvals still apply\]\n\/example$/);
	f.settle();
	assert.equal((await answer).text, "answer");
	assert(port.delivery(turn, "local-drained"));
	port.close();
});

test("Matrix media survives text appends; busy speech and mixed replies never dispatch or play", async () => {
	const f = fixture({ followAppends: true }), port = f.open({ current: () => true });
	function append(id) {
		f.branch.push({ id, type: "message", message: { role: "user", content: "typed" } });
		assert(port.current());
	}
	function start(turnId) {
		const turn = { callId: port.origin.callId, turnId };
		assert(port.start(turn));
		return turn;
	}
	append("while-listening");
	f.flags.idle = false;
	const busy = start(1);
	f.flags.idle = true;
	assert.equal(await port.review(busy, "dropped even after idle"), undefined);
	assert.equal(await port.review(busy, "not replayed"), undefined);
	const interrupted = start(2);
	append("during-capture");
	assert.equal(await port.review(interrupted, "dropped after append"), undefined);
	assert.equal(f.prompts.length, 0);
	const pending = port.review(start(3), "voice");
	await tick();
	append("during-reply");
	f.settle();
	assert.equal(await pending, undefined);
	assert(port.current());
	const next = port.review(start(4), "next voice");
	await tick(); f.settle();
	assert.equal((await next)?.text, "answer");
	f.branch.splice(-2); // An actual rewind, not an append.
	assert(!port.current());
	port.close();
});

test("interruptions preserve Pi work, review latest correction, reject stale and duplicate delivery", async () => {
	const f = fixture(), call = f.open();
	const [a, b, c] = [1, 2, 3].map(turnId => ({ callId: call.origin.callId, turnId }));
	assert(call.start(a));
	const first = call.review(a, "blue");
	await tick(); f.reviews.shift().resolve(true); await tick();
	assert(call.start(b));
	const skipped = call.review(b, "red");
	assert(call.start(c));
	const last = call.review(c, "green");
	await tick();
	assert.equal(f.reviews.length, 0);
	assert.equal(f.prompts.length, 1);
	f.settle();
	assert.equal(await first, undefined);
	assert.equal(await skipped, undefined);
	await tick();
	assert.equal(f.reviews.length, 1);
	assert.match(f.reviews[0].body, /green/);
	f.reviews.shift().resolve(true); await tick(); f.settle();
	assert.deepEqual(await last, { ...c, approval: "approved", text: "answer" });
	assert(!call.delivery(a, "delivered"));
	assert(call.delivery(c, "delivered"));
	assert(!call.delivery(c, "delivered"));
	f.owner.abort();
	assert(call.signal.aborted);
});
