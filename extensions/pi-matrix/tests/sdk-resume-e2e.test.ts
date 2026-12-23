/** End-to-end resume test against the real matrix-js-sdk over a local loopback HTTP stub. */

import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { MatrixBridgeClient } from "../client.js";
import { MatrixJsSdkAdapter } from "../js-sdk-adapter.js";
import { FileSyncStateStore } from "../sync-state.js";
import { MatrixTransport } from "../transport.js";
import type { MatrixConfig } from "../types.js";

describe("real matrix-js-sdk cursor resume e2e", () => {
	it("passes saved sync.json cursor via since= on first /sync, delivers downtime mail, and holds cursor until read", async () => {
		const storagePath = mkdtempSync(join(tmpdir(), "matrix-sdk-resume-"));
		const syncUrls: string[] = [];
		const roomId = "!room:example.invalid";
		const server = createServer((req, res) => {
			const url = new URL(req.url ?? "/", "http://127.0.0.1");
			res.writeHead(200, { "content-type": "application/json" });
			if (url.pathname.endsWith("/pushrules/")) {
				res.end(JSON.stringify({ global: {} }));
				return;
			}
			if (url.pathname.includes("/filter")) {
				res.end(JSON.stringify({ filter_id: "f1" }));
				return;
			}
			if (url.pathname.endsWith("/join")) {
				res.end(JSON.stringify({ room_id: roomId }));
				return;
			}
			if (url.pathname.endsWith("/sync")) {
				syncUrls.push(url.search);
				const since = url.searchParams.get("since");
				if (since === "s_saved_1") {
					res.end(JSON.stringify({
						next_batch: "s_next_2",
						rooms: {
							join: {
								[roomId]: {
									timeline: {
										events: [{
											type: "m.room.message",
											event_id: "$downtime:1",
											sender: "@jim:example.invalid",
											origin_server_ts: Date.now() - 120_000,
											content: { msgtype: "m.text", body: "sent while down" },
										}],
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
		const store = new FileSyncStateStore({ storagePath });
		await store.save("s_saved_1");

		let transport: MatrixTransport | undefined;
		const config: MatrixConfig = {
			homeserver: `http://127.0.0.1:${port}`,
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
			expect(transport.pendingCount("")).toBe(1);
			// Cursor must still be held at s_saved_1 while the downtime message is unread.
			expect(await store.load()).toBe("s_saved_1");

			// Consuming the unread buffer delivers the message and flushes the new cursor.
			const received = transport.receive("agent");
			expect(received).toHaveLength(1);
			expect(received[0]).toMatchObject({ id: "$downtime:1", text: "sent while down" });
			await adapter.flushCursor();
			expect(await store.load()).toBe("s_next_2");
		} finally {
			await client.stop();
			await new Promise<void>((resolve) => server.close(() => resolve()));
			rmSync(storagePath, { recursive: true, force: true });
		}
	});
});
