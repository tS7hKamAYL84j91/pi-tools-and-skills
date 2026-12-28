import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { MatrixBridgeClient } from "../../extensions/pi-matrix/client.js";
import { MatrixJsSdkAdapter } from "../../extensions/pi-matrix/js-sdk-adapter.js";
import { FileSyncStateStore } from "../../extensions/pi-matrix/sync-state.js";
import { MatrixTransport } from "../../extensions/pi-matrix/transport.js";
import { DEFAULT_INGRESS, type MatrixConfig } from "../../extensions/pi-matrix/types.js";

const origin = "https://fixture.invalid", userId = "@bot:fixture.invalid", peer = "@peer:fixture.invalid";
const header = "X-CoAS-Matrix-Backend";
const root = mkdtempSync(join(tmpdir(), "matrix-switch-"));
afterEach(() => { vi.unstubAllGlobals(); rmSync(root, { recursive: true, force: true }); });

// Only the HTTP boundary is synthetic: real JS SDK sync, channel buffer, cache and file cursor.
test("old → pinned new → old: no crossed cursors, replay, redirected credentials or unguarded text", async () => {
	for (const [backend, resume] of [["old", false], ["new", false], ["new", true], ["old", true]] as const) {
		const roomId = `!${backend}:fixture.invalid`, storagePath = join(root, backend);
		const config: MatrixConfig = { homeserver: origin, userId, roomId, trustedSenders: [peer], allowAnySender: false,
			verifyIdentity: true, accessToken: `synthetic-${backend}`, storagePath, attachmentCachePath: join(storagePath, "media"),
			maxAttachmentBytes: 1024, allowedMimePrefixes: ["image/", "audio/"], channelLabel: "matrix", ingress: DEFAULT_INGRESS,
			privateBinding: backend === "new" ? { backend, deviceId: "BOT" } : undefined };
		const store = new FileSyncStateStore({ storagePath, binding: [origin, userId, roomId, ""] });
		const saved = await store.load();
		expect(!!saved).toBe(resume);
		const state = [
			{ type: "m.room.create", state_key: "", content: { creator: userId } },
			{ type: "m.room.join_rules", state_key: "", content: { join_rule: "invite" } },
			...[userId, peer].map(state_key => ({ type: "m.room.member", state_key, content: { membership: "join" } })),
		];
		const media = [Buffer.from("89504e470d0a1a0a", "hex"), Buffer.from("OggS-fixture")];
		const messages = ["m.text", "m.image", "m.audio"].map((msgtype, i) => ({ type: "m.room.message", sender: peer,
			event_id: `$${backend}${i}`, content: { msgtype, body: `sample-${i}`, ...(i && { url: `mxc://fixture.invalid/${i}`,
				info: { mimetype: i === 1 ? "image/png" : "audio/ogg", size: media[i-1]!.length } }) } }));
		const replies: string[] = [], violations: string[] = [];
		let syncs = 0, encrypted = false, downloads = 0;
		vi.stubGlobal("fetch", async (url: string | URL, init: RequestInit = {}) => {
			const target = new URL(url), path = target.pathname, headers = new Headers(init.headers);
			if (target.origin !== origin) throw Error("unexpected origin");
			if (headers.has("authorization") && config.privateBinding && (headers.get(header) !== backend || init.redirect !== "error")) violations.push("unfenced");
			if (path.endsWith("/versions")) return Response.json({ versions: ["v1.11"] }, { headers: { [header]: backend } });
			if (path.endsWith("/whoami")) return Response.json({ user_id: userId, device_id: "BOT" });
			if (path.endsWith("/state")) return Response.json(encrypted ? [...state, { type: "m.room.encryption" }] : state);
			if (path.includes("/join/")) return Response.json({ room_id: roomId });
			if (path.includes("/filter")) return Response.json({ filter_id: "1" });
			if (path.includes("/download/")) { downloads++; return new Response(media[Number(path.at(-1))-1], { headers: { "Content-Type": path.endsWith("1") ? "image/png" : "audio/ogg" } }); }
			if (path.includes("/send/")) {
				replies.push(JSON.parse(String(init.body))["m.relates_to"]["m.in_reply_to"].event_id);
				return Response.json({ event_id: "$ack" });
			}
			if (path.endsWith("/sync")) {
				if (syncs++ > 0) return new Promise<Response>((_, reject) => init.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true }));
				if (target.searchParams.get("since") !== (saved?.nextBatch ?? null)) violations.push("cursor");
				const timeline = resume ? [...messages, { ...messages[0], event_id: `$${backend}fresh` }] : messages;
				return Response.json({ next_batch: `${backend}-${resume}`, rooms: { join: { [roomId]: {
					state: { events: state.map((e, i) => ({ ...e, event_id: `$state${i}`, sender: userId, origin_server_ts: Date.now() })) },
					timeline: { events: timeline.map(e => ({ ...e, origin_server_ts: Date.now() })), limited: false, prev_batch: "prev" },
				} } } });
			}
			return Response.json({});
		});
		const adapter = new MatrixJsSdkAdapter(store, { canPersistCursor: () => !channel.pendingCount("") });
		const client: MatrixBridgeClient = new MatrixBridgeClient(config, adapter);
		const channel: MatrixTransport = new MatrixTransport(client);
		try {
			await client.start(msg => channel.pushInbound(msg));
			await vi.waitFor(() => expect(channel.pendingCount("")).toBe(resume ? 1 : 3), { timeout: 2000 });
			const batch = channel.receive("");
			expect(batch.map(m => m.id).sort()).toEqual(resume ? [`$${backend}fresh`] : messages.map(m => m.event_id));
			expect(downloads).toBe(resume ? 0 : 2);
			if (!resume) for (const i of [1, 2]) {
				const attachment = batch.find(m => m.id === messages[i]!.event_id)!.attachments![0]!;
				expect(readFileSync(attachment.localPath!)).toEqual(media[i-1]);
			}
			expect((await channel.send({} as never, "", "fixture reply")).accepted).toBe(true);
			expect(replies).toEqual([batch.at(-1)!.id]);
			if (config.privateBinding) {
				encrypted = true;
				expect((await channel.send({} as never, "", "must not leave")).accepted).toBe(false);
				expect(replies).toHaveLength(1);
			}
			await adapter.flushCursor();
			expect(violations).toEqual([]);
		} finally { await client.stop(); }
	}
}, 15000);
