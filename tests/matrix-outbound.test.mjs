/**
 * Offline tests for sendMatrixAttachment (extensions/pi-matrix/outbound.ts).
 * Uses only node builtins + a fake global fetch; no services, credentials, or
 * live Matrix.
 */

import { registerHooks } from "node:module";

registerHooks({
	resolve(specifier, context, next) {
		try {
			return next(specifier, context);
		} catch (err) {
			if (specifier.endsWith(".js") && !specifier.startsWith("node:")) {
				return next(`${specifier.slice(0, -3)}.ts`, context);
			}
			throw err;
		}
	},
});

import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const { sendMatrixAttachment } = await import("../extensions/pi-matrix/outbound.ts");

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
const BOT = "@bot:example";
const ALICE = "@alice:example";
const ROOM = "!room:example";
const SERVER = "https://matrix.example";
const TOKEN = "fake-token";
const UPLOAD_URI = "mxc://example/media-1";

function makeOutbox() {
	const dir = mkdtempSync(join(tmpdir(), "mtx-out-"));
	chmodSync(dir, 0o700);
	return { dir, write: (name, bytes) => writeFileSync(join(dir, name), bytes, { mode: 0o600 }) };
}

function makeConfig(outbox, overrides = {}) {
	return {
		outbox: { directory: outbox.dir, recipient: ALICE },
		roomId: ROOM,
		sharedRoomId: undefined,
		homeserver: SERVER,
		userId: BOT,
		accessToken: TOKEN,
		allowAnySender: false,
		trustedSenders: [ALICE],
		...overrides,
	};
}

function json(obj) {
	return new Response(JSON.stringify(obj), { status: 200 });
}

const ROSTER_GOOD = [
	{ type: "m.room.join_rules", state_key: "", content: { join_rule: "invite" } },
	{ type: "m.room.history_visibility", state_key: "", content: { history_visibility: "shared" } },
	{ type: "m.room.member", state_key: BOT, content: { membership: "join" } },
	{ type: "m.room.member", state_key: ALICE, content: { membership: "join" } },
];
const ROSTER_THIRD = [...ROSTER_GOOD, { type: "m.room.member", state_key: "@charlie:example", content: { membership: "join" } }];
const ROSTER_PUBLIC = ROSTER_GOOD.map((e) =>
	e.state_key === "" && e.type === "m.room.join_rules" ? { ...e, content: { join_rule: "public" } } : e);
const ROSTER_ENCRYPTED = [...ROSTER_GOOD, { type: "m.room.encryption", state_key: "", content: { algorithm: "m.olm.v1.curve25519-aes-sha2" } }];
const ROSTER_CHANGED = [
	{ type: "m.room.join_rules", state_key: "", content: { join_rule: "invite" } },
	{ type: "m.room.history_visibility", state_key: "", content: { history_visibility: "shared" } },
	{ type: "m.room.member", state_key: BOT, content: { membership: "join" } },
];

function installFake({ stateProvider, uploadUri, whoami }) {
	const calls = [];
	globalThis.fetch = async (url, init) => {
		const u = new URL(String(url));
		const call = { url: u, init };
		calls.push(call);
		if (u.pathname.endsWith("/whoami")) return json(whoami || { user_id: BOT });
		if (u.pathname.endsWith("/state")) return json(stateProvider ? stateProvider(calls) : ROSTER_GOOD);
		if (u.pathname.includes("/upload")) return json({ content_uri: uploadUri || UPLOAD_URI });
		if (u.pathname.includes("/send/m.room.message/")) return json({ event_id: "$evt:example" });
		throw new Error(`unexpected route: ${u.pathname}`);
	};
	return calls;
}

function label(call) {
	const p = call.url.pathname;
	if (p.endsWith("/whoami")) return "whoami";
	if (p.endsWith("/state")) return "state";
	if (p.includes("/upload")) return "upload";
	if (p.includes("/send/m.room.message/")) return "send";
	return p;
}

function assertAllRedirectError(calls) {
	for (const c of calls) {
		assert.equal(c.init.redirect, "error", `redirect should be 'error' for ${label(c)}`);
		assert.equal(c.init.credentials, "omit", `credentials should be 'omit' for ${label(c)}`);
		assert.equal(c.init.headers.Authorization, `Bearer ${TOKEN}`, `auth header for ${label(c)}`);
	}
}

function findCall(calls, name) {
	const found = calls.filter((c) => label(c) === name);
	assert.equal(found.length, 1, `expected exactly one ${name} call`);
	return found[0];
}

function runHappy(outbox, { stateProvider, uploadUri, whoami } = {}) {
	const calls = installFake({ stateProvider, uploadUri, whoami });
	const lifetime = new AbortController().signal;
	return sendMatrixAttachment(makeConfig(outbox), "hello", "photo.png", lifetime).then(() => calls);
}

test("outbound: two leads sharing a bot have separate default files and fixed rooms", async (t) => {
	const temp = makeOutbox();
	const oldHome = process.env.HOME;
	const oldFetch = globalThis.fetch;
	process.env.HOME = temp.dir;
	t.after(() => {
		if (oldHome === undefined) delete process.env.HOME;
		else process.env.HOME = oldHome;
		globalThis.fetch = oldFetch;
		rmSync(temp.dir, { recursive: true, force: true });
	});
	const otherRoom = "!other:example";
	const otherRecipient = "@bob:example";
	const { matrixOutboxFor } = await import("../extensions/pi-matrix/config.ts");
	const sharedRoomId = "!shared:example";
	const first = makeConfig(temp, { sharedRoomId });
	const second = makeConfig(temp, { roomId: otherRoom, trustedSenders: [otherRecipient], sharedRoomId });
	for (const config of [first, second]) {
		config.outbox = matrixOutboxFor(config);
		assert(config.outbox.directory.startsWith(`${join(temp.dir, ".pi", "agent", "matrix-outbox")}/`));
		mkdirSync(config.outbox.directory, { recursive: true, mode: 0o700 });
	}
	assert.notEqual(first.outbox.directory, second.outbox.directory);
	assert.deepEqual(matrixOutboxFor({ ...first, homeserver: `${SERVER}/` }), first.outbox);
	for (const overrides of [
		{ roomId: undefined }, { roomId: sharedRoomId }, { allowAnySender: true }, { trustedSenders: [] },
		{ trustedSenders: [ALICE, otherRecipient] }, { homeserver: "http://matrix.example" },
	]) assert.equal(matrixOutboxFor({ ...first, ...overrides }), undefined);

	const name = "same.png";
	const secondBytes = Buffer.concat([PNG, Buffer.from([4, 5, 6])]);
	writeFileSync(join(second.outbox.directory, name), secondBytes, { mode: 0o600 });
	const calls = installFake({
		stateProvider: (list) => (list.at(-1).url.pathname.includes(encodeURIComponent(otherRoom))
			? ROSTER_GOOD.map((e) => (e.state_key === ALICE ? { ...e, state_key: otherRecipient } : e))
			: ROSTER_GOOD),
	});
	const signal = new AbortController().signal;
	await assert.rejects(sendMatrixAttachment(first, "", name, signal), /private regular file/);
	assert.equal(calls.length, 0);
	writeFileSync(join(first.outbox.directory, name), PNG, { mode: 0o600 });
	await sendMatrixAttachment(first, "", name, signal);
	await sendMatrixAttachment(second, "", name, signal);
	assert.deepEqual(calls.filter((c) => label(c) === "upload").map((c) => Buffer.from(c.init.body)), [PNG, secondBytes]);
	assert.deepEqual(
		calls.filter((c) => label(c) === "send").map((c) => decodeURIComponent(c.url.pathname).split("/")[5]),
		[ROOM, otherRoom],
	);
});

test("outbound: valid PNG uploads exact bytes, native m.image PUT, fixed route, no redirect", async (t) => {
	const outbox = makeOutbox();
	const origFetch = globalThis.fetch;
	t.after(() => { globalThis.fetch = origFetch; rmSync(outbox.dir, { recursive: true, force: true }); });
	outbox.write("photo.png", PNG);

	const calls = await runHappy(outbox);
	assertAllRedirectError(calls);
	assert.deepEqual(calls.map(label), ["whoami", "state", "upload", "state", "send"]);

	const up = findCall(calls, "upload");
	assert.equal(up.init.method, "POST");
	assert.equal(up.url.searchParams.get("filename"), "photo.png");
	assert.equal(up.init.headers["Content-Type"], "image/png");
	assert.equal(Buffer.compare(Buffer.from(up.init.body), PNG), 0, "uploaded raw PNG bytes must match exactly");

	const send = findCall(calls, "send");
	assert.equal(send.init.method, "PUT");
	assert.equal(send.init.headers["Content-Type"], "application/json");
	const body = JSON.parse(send.init.body);
	assert.equal(body.msgtype, "m.image");
	assert.equal(body.body, "hello");
	assert.equal(body.filename, "photo.png");
	assert.equal(body.url, UPLOAD_URI);
	assert.deepEqual(body.info, { size: PNG.length, mimetype: "image/png" });
});

test("outbound: sends a newly staged file on the same config, with filename as body when uncaptioned", async (t) => {
	const outbox = makeOutbox();
	const origFetch = globalThis.fetch;
	t.after(() => { globalThis.fetch = origFetch; rmSync(outbox.dir, { recursive: true, force: true }); });
	const config = makeConfig(outbox);
	const lifetime = new AbortController().signal;
	const calls = installFake({});
	outbox.write("one.png", PNG);
	await sendMatrixAttachment(config, "caption", "one.png", lifetime);
	outbox.write("two.png", PNG);
	await sendMatrixAttachment(config, "", "two.png", lifetime);
	const events = calls.filter((call) => label(call) === "send").map((call) => JSON.parse(call.init.body));
	assert.deepEqual(events.map(({ body, filename }) => [body, filename]), [["caption", "one.png"], ["two.png", "two.png"]]);
});

test("outbound: whoami mismatch rejects before room verification", async (t) => {
	const outbox = makeOutbox();
	const origFetch = globalThis.fetch;
	t.after(() => { globalThis.fetch = origFetch; rmSync(outbox.dir, { recursive: true, force: true }); });
	outbox.write("photo.png", PNG);
	const calls = installFake({ whoami: { user_id: "@evil:example" } });
	await assert.rejects(sendMatrixAttachment(makeConfig(outbox), "x", "photo.png", new AbortController().signal), /not verified/);
	assert.deepEqual(calls.map(label), ["whoami"]);
});

test("outbound: third roster member rejects", async (t) => {
	const outbox = makeOutbox();
	const origFetch = globalThis.fetch;
	t.after(() => { globalThis.fetch = origFetch; rmSync(outbox.dir, { recursive: true, force: true }); });
	outbox.write("photo.png", PNG);
	const calls = installFake({ stateProvider: () => ROSTER_THIRD });
	await assert.rejects(sendMatrixAttachment(makeConfig(outbox), "x", "photo.png", new AbortController().signal), /not verified/);
	assert.deepEqual(calls.map(label), ["whoami", "state"]);
});

test("outbound: encrypted room rejects", async (t) => {
	const outbox = makeOutbox();
	const origFetch = globalThis.fetch;
	t.after(() => { globalThis.fetch = origFetch; rmSync(outbox.dir, { recursive: true, force: true }); });
	outbox.write("photo.png", PNG);
	const calls = installFake({ stateProvider: () => ROSTER_ENCRYPTED });
	await assert.rejects(sendMatrixAttachment(makeConfig(outbox), "x", "photo.png", new AbortController().signal), /not verified/);
	assert.deepEqual(calls.map(label), ["whoami", "state"]);
});

test("outbound: public room rejects", async (t) => {
	const outbox = makeOutbox();
	const origFetch = globalThis.fetch;
	t.after(() => { globalThis.fetch = origFetch; rmSync(outbox.dir, { recursive: true, force: true }); });
	outbox.write("photo.png", PNG);
	const calls = installFake({ stateProvider: () => ROSTER_PUBLIC });
	await assert.rejects(sendMatrixAttachment(makeConfig(outbox), "x", "photo.png", new AbortController().signal), /not verified/);
	assert.deepEqual(calls.map(label), ["whoami", "state"]);
});

test("outbound: membership changed after upload rejects send", async (t) => {
	const outbox = makeOutbox();
	const origFetch = globalThis.fetch;
	t.after(() => { globalThis.fetch = origFetch; rmSync(outbox.dir, { recursive: true, force: true }); });
	outbox.write("photo.png", PNG);
	const calls = installFake({
		stateProvider: (calls) => (calls.filter((c) => label(c) === "state").length === 1 ? ROSTER_GOOD : ROSTER_CHANGED),
	});
	await assert.rejects(sendMatrixAttachment(makeConfig(outbox), "x", "photo.png", new AbortController().signal), /not verified/);
	assert.deepEqual(calls.map(label), ["whoami", "state", "upload", "state"]);
});

test("outbound: missing outbox file rejects with no network calls", async (t) => {
	const outbox = makeOutbox();
	const origFetch = globalThis.fetch;
	t.after(() => { globalThis.fetch = origFetch; rmSync(outbox.dir, { recursive: true, force: true }); });
	const calls = installFake({});
	await assert.rejects(sendMatrixAttachment(makeConfig(outbox), "x", "photo.png", new AbortController().signal), /private regular file/);
	assert.equal(calls.length, 0);
});

test("outbound: wrong MXC upload result rejects send", async (t) => {
	const outbox = makeOutbox();
	const origFetch = globalThis.fetch;
	t.after(() => { globalThis.fetch = origFetch; rmSync(outbox.dir, { recursive: true, force: true }); });
	outbox.write("photo.png", PNG);
	const calls = installFake({ uploadUri: "mxc://evil-domain/media-9" });
	await assert.rejects(sendMatrixAttachment(makeConfig(outbox), "x", "photo.png", new AbortController().signal), /not verified/);
	assert.deepEqual(calls.map(label), ["whoami", "state", "upload"]);
});
