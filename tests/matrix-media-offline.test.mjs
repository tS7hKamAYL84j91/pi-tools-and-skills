/**
 * Offline regression tests for the repo's Matrix media handling.
 *
 * Exercises the real source (extensions/pi-matrix) for normal text, image,
 * audio/voice-note, video, and file events, plus rejection paths. All media
 * and transport are faked: global fetch is stubbed for downloads, the adapter
 * is a fake, and config is built inline (no credentials, no live homeserver).
 *
 * Run:
 *   env -i PATH="$PATH" HOME=/nonexistent PI_OFFLINE=1 \
 *     node --test --experimental-transform-types --test-concurrency=1 \
 *     tests/matrix-media-offline.test.mjs
 *
 * NOTE: `--experimental-transform-types` is required because the repo's TS
 * source (extensions/pi-matrix/resource-bounds.ts) uses constructor parameter
 * properties, which Node's default strip-only mode cannot parse. The
 * registerHooks below only maps `.js` specifiers -> `.ts` source; it does not
 * change TypeScript syntax handling.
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

import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const { extractMatrixAttachment } = await import("../extensions/pi-matrix/attachments.ts");
const { MatrixBridgeClient } = await import("../extensions/pi-matrix/client.ts");

const MEDIA_MSGTYPES = ["m.image", "m.audio", "m.video", "m.file"];

function createConfig(cachePath) {
	return {
		homeserver: "https://matrix.example",
		userId: "@bot:example",
		roomId: "!room:example",
		accessToken: "fake-token",
		storagePath: cachePath,
		attachmentCachePath: cachePath,
		maxAttachmentBytes: 25 * 1024 * 1024,
		allowedMimePrefixes: ["image/", "audio/", "video/", "text/", "application/pdf"],
		channelLabel: "matrix",
		trustedSenders: ["@alice:example"],
		allowAnySender: false,
		ingress: {},
	};
}

function mediaEvent(msgtype, overrides = {}) {
	return {
		sender: "@alice:example",
		event_id: "$media-evt:example",
		origin_server_ts: 1,
		content: {
			msgtype,
			body: `sample.${msgtype.split(".")[1]}`,
			url: "mxc://example/media-1",
			info: { mimetype: mimeFor(msgtype), size: 8 },
		},
		...overrides,
	};
}

function mimeFor(msgtype) {
	switch (msgtype) {
		case "m.image": return "image/png";
		case "m.audio": return "audio/mpeg";
		case "m.video": return "video/mp4";
		default: return "application/pdf";
	}
}

/** Point global fetch at a fake media response with the given content type. */
function setFetch(contentType = "application/octet-stream", body = "media-bytes") {
	globalThis.fetch = async () => new Response(body, { headers: { "content-type": contentType } });
}

function fakeAdapter() {
	const state = { cbs: null };
	const adapter = {
		start: async (_config, callbacks) => { state.cbs = callbacks; },
		stop: async () => {},
		joinRoom: async () => {},
		leaveRoom: async () => {},
		sendMessage: async () => ({ eventId: "$sent:example" }),
		isConnected: () => true,
		crypto: null,
	};
	adapter._cbs = () => state.cbs;
	return adapter;
}

test("matrix media: image / audio / video / file downloads and caches with the right kind", async (t) => {
	const cachePath = mkdtempSync(join(tmpdir(), "matrix-offline-media-"));
	const origFetch = globalThis.fetch;
	t.after(() => { globalThis.fetch = origFetch; rmSync(cachePath, { recursive: true, force: true }); });

	const config = createConfig(cachePath);
	const expectedKinds = { "m.image": "image", "m.audio": "audio", "m.video": "video", "m.file": "file" };

	for (const msgtype of MEDIA_MSGTYPES) {
		setFetch(mimeFor(msgtype));
		const result = await extractMatrixAttachment({ config, client: {}, roomId: config.roomId, event: mediaEvent(msgtype) });
		assert.ok(result, `expected result for ${msgtype}`);
		assert.equal(result.kind, expectedKinds[msgtype], `${msgtype} kind`);
		assert.equal(result.error, undefined, `${msgtype} should succeed`);
		assert.ok(result.localPath, `${msgtype} should have a local path`);
		assert.ok(existsSync(result.localPath), `${msgtype} file should exist on disk`);
		assert.equal(result.mimeType, mimeFor(msgtype));
		assert.equal(result.roomId, config.roomId);
	}
});

test("matrix media: non-media msgtype returns null (no attachment)", async () => {
	const cachePath = mkdtempSync(join(tmpdir(), "matrix-offline-nonmedia-"));
	try {
		const config = createConfig(cachePath);
		const result = await extractMatrixAttachment({ config, client: {}, roomId: config.roomId, event: mediaEvent("m.text") });
		assert.equal(result, null);
	} finally {
		rmSync(cachePath, { recursive: true, force: true });
	}
});

test("matrix media: rejects events with no mxc URL", async () => {
	const cachePath = mkdtempSync(join(tmpdir(), "matrix-offline-nourl-"));
	try {
		const config = createConfig(cachePath);
		const event = mediaEvent("m.file", { content: { msgtype: "m.file", body: "file.bin" } });
		const result = await extractMatrixAttachment({ config, client: {}, roomId: config.roomId, event });
		assert.ok(result);
		assert.match(result.error, /mxc:\/\/ URL/);
		assert.equal(result.localPath, undefined);
	} finally {
		rmSync(cachePath, { recursive: true, force: true });
	}
});

test("matrix media: rejects oversize events", async () => {
	const cachePath = mkdtempSync(join(tmpdir(), "matrix-offline-oversize-"));
	try {
		const config = createConfig(cachePath);
		const event = mediaEvent("m.file", {
			content: { msgtype: "m.file", body: "big.bin", url: "mxc://example/big", info: { mimetype: "application/octet-stream", size: config.maxAttachmentBytes + 1 } },
		});
		const result = await extractMatrixAttachment({ config, client: {}, roomId: config.roomId, event });
		assert.ok(result);
		assert.match(result.error, /exceeds maxAttachmentBytes/);
		assert.equal(result.localPath, undefined);
	} finally {
		rmSync(cachePath, { recursive: true, force: true });
	}
});

test("matrix media: rejects disallowed MIME types", async () => {
	const cachePath = mkdtempSync(join(tmpdir(), "matrix-offline-mime-"));
	try {
		const config = createConfig(cachePath);
		config.allowedMimePrefixes = ["image/"];
		const event = mediaEvent("m.file", {
			content: { msgtype: "m.file", body: "run.exe", url: "mxc://example/exe", info: { mimetype: "application/x-msdownload", size: 4 } },
		});
		const result = await extractMatrixAttachment({ config, client: {}, roomId: config.roomId, event });
		assert.ok(result);
		assert.match(result.error, /MIME type not allowed/);
		assert.equal(result.localPath, undefined);
	} finally {
		rmSync(cachePath, { recursive: true, force: true });
	}
});

test("matrix media: defers encrypted media when no SDK crypto is available", async () => {
	const cachePath = mkdtempSync(join(tmpdir(), "matrix-offline-enc-"));
	try {
		const config = createConfig(cachePath);
		const event = mediaEvent("m.file", {
			content: { msgtype: "m.file", body: "secret.bin", file: { url: "mxc://example/enc" }, info: { mimetype: "image/png", size: 4 } },
		});
		const result = await extractMatrixAttachment({ config, client: { crypto: null }, roomId: config.roomId, event });
		assert.ok(result);
		assert.match(result.error, /deferred|unavailable/);
		assert.equal(result.encrypted, true);
		assert.equal(result.localPath, undefined);
	} finally {
		rmSync(cachePath, { recursive: true, force: true });
	}
});

test("matrix text: trusted text message flows through the bridge to the handler", async (t) => {
	const cachePath = mkdtempSync(join(tmpdir(), "matrix-offline-text-"));
	t.after(() => rmSync(cachePath, { recursive: true, force: true }));
	const config = createConfig(cachePath);
	const adapter = fakeAdapter();
	const client = new MatrixBridgeClient(config, adapter);
	const received = [];

	await client.start((msg) => received.push(msg));
	await adapter._cbs().onMessage({
		roomId: config.roomId,
		sender: "@alice:example",
		eventId: "$text:example",
		timestampMs: 2,
		content: { msgtype: "m.text", body: "hello from alice" },
		isHistorical: false,
		isLocalEcho: false,
	});

	assert.equal(received.length, 1);
	assert.equal(received[0].body, "hello from alice");
	assert.equal(received[0].senderMxid, "@alice:example");
	assert.equal(received[0].attachments, undefined);
});

test("matrix text: untrusted sender is dropped before reaching the handler", async (t) => {
	const cachePath = mkdtempSync(join(tmpdir(), "matrix-offline-untrusted-"));
	t.after(() => rmSync(cachePath, { recursive: true, force: true }));
	const config = createConfig(cachePath);
	const adapter = fakeAdapter();
	const client = new MatrixBridgeClient(config, adapter);
	const received = [];

	await client.start((msg) => received.push(msg));
	await adapter._cbs().onMessage({
		roomId: config.roomId,
		sender: "@mallory:example", // not trusted
		eventId: "$evil:example",
		timestampMs: 3,
		content: { msgtype: "m.text", body: "pwned" },
		isHistorical: false,
		isLocalEcho: false,
	});

	assert.equal(received.length, 0);
});

test("matrix text: media event flows through the bridge and surfaces an attachment", async (t) => {
	const cachePath = mkdtempSync(join(tmpdir(), "matrix-offline-bridge-media-"));
	const origFetch = globalThis.fetch;
	setFetch("image/png");
	t.after(() => { globalThis.fetch = origFetch; rmSync(cachePath, { recursive: true, force: true }); });
	const config = createConfig(cachePath);
	const adapter = fakeAdapter();
	const client = new MatrixBridgeClient(config, adapter);
	const received = [];

	await client.start((msg) => received.push(msg));
	await adapter._cbs().onMessage({
		roomId: config.roomId,
		sender: "@alice:example",
		eventId: "$img:example",
		timestampMs: 4,
		content: { msgtype: "m.image", body: "photo.png", url: "mxc://example/photo", info: { mimetype: "image/png", size: 8 } },
		isHistorical: false,
		isLocalEcho: false,
	});

	assert.equal(received.length, 1);
	assert.equal(received[0].body, "photo.png");
	assert.equal(received[0].attachments.length, 1);
	assert.equal(received[0].attachments[0].kind, "image");
	assert.ok(existsSync(received[0].attachments[0].localPath));
});
