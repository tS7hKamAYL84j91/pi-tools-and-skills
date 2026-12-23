// Opt-in real SDK/bridge test in Q's disposable synthetic lab. No live Matrix.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { loadMatrixLab } from "./matrix-lab-config.mjs";

const types = [
	["image.jpg", "m.image", "image/jpeg", "image"], ["note.ogg", "m.audio", "audio/ogg", "audio"],
	["document.pdf", "m.file", "application/pdf", "file"], ["clip.webm", "m.video", "video/webm", "video"],
];
const max = 2 * 1024 * 1024;
const hash = data => createHash("sha256").update(data).digest("hex");

async function until(read) {
	const deadline = performance.now() + 12000;
	let value = read();
	while (!value && performance.now() < deadline) {
		await wait(25);
		value = read();
	}
	assert(value, "synthetic delivery timed out");
	return value;
}

let phase = "load synthetic descriptor", lab;
try {
	lab = await loadMatrixLab();
	const { createClient } = await import("matrix-js-sdk");
	const { MatrixJsSdkAdapter, silenceSdkGlobalLogger } = await import("../extensions/pi-matrix/js-sdk-adapter.ts");
	const { MatrixBridgeClient } = await import("../extensions/pi-matrix/client.ts");
	await silenceSdkGlobalLogger();
	const quiet = { trace() {}, debug() {}, info() {}, log() {}, warn() {}, error() {}, getChild() { return this; } };
	const scratch = await mkdtemp(join(tmpdir(), "matrix-lab-media-"));
	const bridges = [];
	const mkSdk = identity => createClient({ baseUrl: lab.homeserver, userId: identity.user_id,
		accessToken: identity.access_token, deviceId: identity.device_id, logger: quiet, localTimeoutMs: 8000 });
	async function peer(identity, trusted, label) {
		const inbound = new Map();
		const adapter = new MatrixJsSdkAdapter({ load: async () => null, save: async () => {}, reset: async () => {} });
		const bridge = new MatrixBridgeClient({ homeserver: lab.homeserver, userId: identity.user_id,
			accessToken: identity.access_token, roomId: lab.room_id, storagePath: scratch, attachmentCachePath: join(scratch, label),
			trustedSenders: [trusted.user_id], allowAnySender: false, verifyIdentity: true,
			maxAttachmentBytes: max, allowedMimePrefixes: types.map(item => item[2]), ingress: {} }, adapter);
		bridges.push(bridge);
		await bridge.start(message => { inbound.set(message.eventId, message); });
		const sdk = mkSdk(identity); // Send/upload only. No second sync loop or writer in Pi.
		const me = await sdk.whoami();
		assert(me.user_id === identity.user_id && me.device_id === identity.device_id);
		return { bridge, sdk, inbound };
	}
	try {
		phase = "verify and start synthetic peers";
		const caller = await peer(lab.caller, lab.lead_text, "caller");
		const lead = await peer(lab.lead_text, lab.caller, "lead");
		for (const [tx, rx, marker] of [[caller, lead, "toward lab lead"], [lead, caller, "toward lab caller"]]) {
			phase = `text ${marker}`;
			await tx.bridge.sendTo(lab.room_id, marker);
			await until(() => [...rx.inbound.values()].find(msg => msg.body === marker));
			for (const [name, msgtype, mimetype, kind] of types) {
				phase = `media ${marker}: ${name}`;
				const path = join(lab.directory, name);
				const st = await stat(path);
				assert(st.isFile() && st.size > 0 && st.size <= max);
				const bytes = await readFile(path);
				const { content_uri: uri } = await tx.sdk.uploadContent(new Blob([bytes], { type: mimetype }), { name, type: mimetype });
				assert(typeof uri === "string" && uri.startsWith("mxc://"));
				const { event_id: event } = await tx.sdk.sendEvent(lab.room_id, "m.room.message", {
					msgtype, body: name, url: uri, info: { mimetype, size: bytes.length },
				});
				const message = await until(() => rx.inbound.get(event));
				const [attachment] = message.attachments;
				assert(attachment?.localPath && attachment.kind === kind && attachment.mimeType === mimetype && !attachment.error);
				const local = await readFile(attachment.localPath);
				assert(local.length === bytes.length && hash(local) === hash(bytes));
			}
		}
		phase = "outsider rejected by private room";
		const outsider = mkSdk(lab.outsider);
		await assert.rejects(outsider.joinRoom(lab.room_id), error => error.httpStatus === 403 && error.errcode === "M_FORBIDDEN");
		await assert.rejects(outsider.sendEvent(lab.room_id, "m.room.message", { msgtype: "m.text", body: "synthetic outsider" }),
			error => error.httpStatus === 403 && error.errcode === "M_FORBIDDEN");
		assert(![...lead.inbound.values(), ...caller.inbound.values()].some(message => message.senderMxid === lab.outsider.user_id));
		phase = "stop both Matrix bridges";
	} finally {
		const stopped = await Promise.allSettled(bridges.map(bridge => bridge.stop()));
		await rm(scratch, { recursive: true, force: true });
		assert(stopped.every(result => result.status === "fulfilled"));
	}
	phase = "verify no SDK requests after stop";
	await lab.finish();
	lab = undefined;
	console.log("PASS Matrix lab: 2 text deliveries, 8 byte-identical attachments, outsider join and send rejected, both bridges stopped");
} catch {
	console.error(`FAIL Matrix lab: ${phase}`);
	process.exitCode = 1;
	if (lab) await lab.finish().catch(() => {});
}
