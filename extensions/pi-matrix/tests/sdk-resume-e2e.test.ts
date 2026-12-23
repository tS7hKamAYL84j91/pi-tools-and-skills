/** End-to-end resume test against the real matrix-js-sdk over a local loopback HTTP stub. */

import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { writeFileAtomic } from "../../../lib/file-persistence.js";

import { MatrixBridgeClient } from "../client.js";
import { MatrixJsSdkAdapter } from "../js-sdk-adapter.js";
import { FileSyncStateStore } from "../sync-state.js";
import { MatrixTransport } from "../transport.js";
import type { MatrixConfig } from "../types.js";

describe("real matrix-js-sdk cursor resume e2e", () => {
	it("resumes a release-written bound checkpoint, suppresses replayed read IDs, delivers unread downtime mail, and advances only after read", async () => {
		const storagePath = mkdtempSync(join(tmpdir(), "matrix-sdk-resume-"));
		const syncUrls: string[] = [];
		const roomId = "!room:example.invalid";
		const server = createServer((req, res) => {
			const url = new URL(req.url ?? "/", "http://127.0.0.1");
			res.writeHead(200, { "content-type": "application/json" });
			if (url.pathname.endsWith("/pushrules/")) { res.end(JSON.stringify({ global: {} })); return; }
			if (url.pathname.includes("/filter")) { res.end(JSON.stringify({ filter_id: "f1" })); return; }
			if (url.pathname.endsWith("/join")) { res.end(JSON.stringify({ room_id: roomId })); return; }
			if (url.pathname.endsWith("/sync")) {
				syncUrls.push(url.search);
				if (url.searchParams.get("since") === "s_saved_1") {
					res.end(JSON.stringify({
						next_batch: "s_next_2",
						rooms: {
							join: {
								[roomId]: {
									timeline: {
										events: [
											{
												type: "m.room.message",
												event_id: "$already_read",
												sender: "@jim:example.invalid",
												origin_server_ts: Date.now() - 180_000,
												content: { msgtype: "m.text", body: "replayed read message" },
											},
											{
												type: "m.room.message",
												event_id: "$downtime:1",
												sender: "@jim:example.invalid",
												origin_server_ts: Date.now() - 120_000,
												content: { msgtype: "m.text", body: "sent while down" },
											},
										],
									},
								},
							},
						},
					}));
					return;
				}
				res.end(JSON.stringify({ next_batch: "s_next_2", rooms: {} }));
				return;
			}
			res.end("{}");
		});

		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		const { port } = server.address() as AddressInfo;
		const homeserver = `http://127.0.0.1:${port}`;
		const binding = [homeserver, "@bot:example.invalid", roomId, ""];
		// Write exact release 03e9887 v1 checkpoint format on disk.
		const bindingDigest = createHash("sha256").update(JSON.stringify(binding)).digest("hex");
		const integrity = createHash("sha256")
			.update(JSON.stringify([bindingDigest, "s_saved_1", ["$already_read"]]))
			.digest("hex");
		await writeFileAtomic(
			join(storagePath, "sync.json"),
			JSON.stringify({
				nextBatch: "s_saved_1",
				consumedEventIds: ["$already_read"],
				version: 1,
				binding: bindingDigest,
				integrity,
			}),
		);

		const store = new FileSyncStateStore({ storagePath, binding });
		let transport: MatrixTransport | undefined;
		const config: MatrixConfig = {
			homeserver,
			userId: "@bot:example.invalid",
			roomId,
			accessToken: "fake-fixture-token",
			storagePath,
			attachmentCachePath: storagePath,
			maxAttachmentBytes: 1024,
			allowedMimePrefixes: [],
			channelLabel: "matrix",
			trustedSenders: ["@jim:example.invalid"],
			allowAnySender: false,
			ingress: {},
		};
		const adapter = new MatrixJsSdkAdapter(store, {
			canPersistCursor: () => (transport?.pendingCount("") ?? 0) === 0,
		});
		const client = new MatrixBridgeClient(config, adapter);
		transport = new MatrixTransport(client);

		try {
			await client.start((msg) => transport?.pushInbound(msg));

			// First /sync must resume from the persisted sync token rather than doing an initial sync.
			expect(syncUrls[0]).toContain("since=s_saved_1");
			// Replayed $already_read must be suppressed; only unread downtime mail enters the buffer.
			expect(transport.pendingCount("")).toBe(1);
			// Cursor must stay held at s_saved_1 while the downtime message is unread.
			expect(await store.load()).toEqual({ nextBatch: "s_saved_1", consumedEventIds: ["$already_read"] });

			// Consuming the unread buffer delivers only the unread mail and advances cursor + consumed IDs.
			const received = transport.receive("agent");
			expect(received).toHaveLength(1);
			expect(received[0]).toMatchObject({ id: "$downtime:1", text: "sent while down" });
			await adapter.flushCursor();
			expect(await store.load()).toEqual({
				nextBatch: "s_next_2",
				consumedEventIds: ["$already_read", "$downtime:1"],
			});
		} finally {
			await client.stop();
			await new Promise<void>((resolve) => server.close(() => resolve()));
			rmSync(storagePath, { recursive: true, force: true });
		}
	});

	it("fails closed without clearing a corrupt sync.json on startup", async () => {
		const storagePath = mkdtempSync(join(tmpdir(), "matrix-sdk-corrupt-"));
		const syncPath = join(storagePath, "sync.json");
		await writeFileAtomic(syncPath, "{not-valid-json");
		const store = new FileSyncStateStore({
			storagePath,
			binding: ["https://matrix.example.invalid", "@bot:example.invalid", "!room:example.invalid", ""],
		});
		const adapter = new MatrixJsSdkAdapter(store);
		try {
			await expect(
				adapter.start(
					{
						homeserver: "https://matrix.example.invalid",
						userId: "@bot:example.invalid",
						roomId: "!room:example.invalid",
						accessToken: "fake-fixture-token",
						storagePath,
						attachmentCachePath: storagePath,
						maxAttachmentBytes: 1024,
						allowedMimePrefixes: [],
						channelLabel: "matrix",
						trustedSenders: ["@jim:example.invalid"],
						allowAnySender: false,
						ingress: {},
					},
					{ onMembership: () => {}, onMessage: () => {} },
				),
			).rejects.toThrow("checkpoint is unreadable or corrupt");
			expect(readFileSync(syncPath, "utf-8")).toBe("{not-valid-json");
		} finally {
			rmSync(storagePath, { recursive: true, force: true });
		}
	});
});
