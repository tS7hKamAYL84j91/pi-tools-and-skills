/**
 * Matrix sync cursor persistence, bound restart checkpoints, consumed-ID replay
 * suppression, unread recovery across shutdowns, and default outbound attachments.
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import { createMessaging } from "../../extensions/pi-agent-hub/messaging/messaging.js";
import type { Registry } from "../../extensions/pi-agent-hub/types.js";
import { getChannel, type InboundMessage } from "../../lib/message-transport.js";

const mocks = vi.hoisted(() => ({
	sdk: {
		MemoryStore: class {
			setSyncToken(_token: string) {}
			async getSavedSyncToken(): Promise<string | null> { return null; }
		},
		createClient: vi.fn(),
		ClientEvent: { Sync: "sync" },
		RoomMemberEvent: { Membership: "membership" },
		RoomEvent: { Timeline: "timeline" },
	},
}));

vi.mock("matrix-js-sdk", () => mocks.sdk);

import {
	MAX_SYNC_CONSUMED_IDS,
	type MatrixAdapterCallbacks,
	type MatrixClientAdapter,
	type MatrixInboundEvent,
	type MatrixSyncCheckpoint,
} from "../../extensions/pi-matrix/adapter.js";
import { MatrixBridgeClient } from "../../extensions/pi-matrix/client.js";
import { loadMatrixConfig, matrixOutboxFor } from "../../extensions/pi-matrix/config.js";
import { installMatrixExtension } from "../../extensions/pi-matrix/index.js";
import { MatrixJsSdkAdapter } from "../../extensions/pi-matrix/js-sdk-adapter.js";
import { FileSyncStateStore } from "../../extensions/pi-matrix/sync-state.js";
import { MatrixTransport } from "../../extensions/pi-matrix/transport.js";
import type { MatrixConfig } from "../../extensions/pi-matrix/types.js";

const waitFor = <T>(fn: () => T | Promise<T>) => vi.waitFor(fn, { interval: 1 });

type Handler = (...args: unknown[]) => unknown;

interface FakeClient {
	on: (event: string, handler: Handler) => void;
	off: (event: string, handler: Handler) => void;
	once: (event: string, handler: Handler) => void;
	startClient: () => Promise<void>;
	stopClient: () => Promise<void>;
	joinRoom: () => Promise<void>;
	emit: (event: string, ...args: unknown[]) => void;
}

function createFakeClient(): FakeClient {
	const listeners = new Map<string, Handler[]>();
	const add = (event: string, handler: Handler) => {
		listeners.set(event, [...(listeners.get(event) ?? []), handler]);
	};
	const remove = (event: string, handler: Handler) => {
		listeners.set(event, (listeners.get(event) ?? []).filter((h) => h !== handler));
	};
	return {
		on: add,
		off: remove,
		once: (event, handler) => {
			if (event === "sync") handler("PREPARED");
		},
		startClient: async () => {},
		stopClient: async () => {},
		joinRoom: async () => {},
		emit: (event, ...args) => {
			for (const handler of listeners.get(event) ?? []) handler(...args);
		},
	};
}

function config(): MatrixConfig {
	return {
		homeserver: "https://matrix.example.org",
		accessToken: "fake-token-not-a-live-secret",
		userId: "@bot:example.org",
		trustedSenders: ["@jim:example.org"],
	} as unknown as MatrixConfig;
}

function timelineEvent(options: { id: string; ts: number; sender?: string; content?: Record<string, unknown> }) {
	return {
		getType: () => "m.room.message",
		getSender: () => options.sender ?? "@jim:example.org",
		getStatus: () => undefined,
		getRoomId: () => "!room:example.org",
		getId: () => options.id,
		getTs: () => options.ts,
		event: { content: options.content ?? { msgtype: "m.text", body: "hello" } },
	};
}

async function startHarness(
	savedToken: string | null,
	save?: (token: string) => Promise<void>,
	canPersistCursor?: () => boolean,
	consumedEventIds: readonly string[] = [],
	handle?: (event: MatrixInboundEvent) => Promise<void>,
) {
	const client = createFakeClient();
	mocks.sdk.createClient.mockReturnValue(client);
	const saveCalls: string[] = [];
	const saveFn = vi.fn(async (checkpoint: MatrixSyncCheckpoint) => {
		saveCalls.push(checkpoint.nextBatch);
		await save?.(checkpoint.nextBatch);
	});
	const load = vi.fn(async () => (savedToken ? { nextBatch: savedToken, consumedEventIds } : null));
	const adapter = new MatrixJsSdkAdapter(
		{ load, save: saveFn, reset: vi.fn(async () => {}) },
		canPersistCursor ? { canPersistCursor } : {},
	);
	const inbound: MatrixInboundEvent[] = [];
	const onLog = vi.fn();
	const callbacks = {
		onMembership: () => {},
		onMessage: (event: MatrixInboundEvent) => {
			inbound.push(event);
			return handle?.(event);
		},
		onLog,
	} as unknown as MatrixAdapterCallbacks;
	await adapter.start(config(), callbacks);
	return { adapter, client, saveFn, saveCalls, load, inbound, onLog };
}

function deferred() {
	let resolve = () => {};
	const promise = new Promise<void>((done) => { resolve = done; });
	return { promise, resolve };
}

describe("MatrixJsSdkAdapter sync cursor persistence", () => {
	it("exposes the persisted cursor to the SDK's initial HTTP sync hook", async () => {
		await startHarness("s_saved");
		const store = mocks.sdk.createClient.mock.lastCall?.[0]?.store;
		await expect(store.getSavedSyncToken()).resolves.toBe("s_saved");
	});

	it("persists the cursor from the current SDK ISyncStateData shape", async () => {
		const { client, saveFn, saveCalls } = await startHarness(null);
		client.emit("sync", "PREPARED", "CONNECTING", {
			oldSyncToken: undefined,
			nextSyncToken: "s_1_2_3",
			catchingUp: false,
		});
		await waitFor(() => expect(saveFn).toHaveBeenCalled());
		expect(saveCalls).toEqual(["s_1_2_3"]);
	});

	it("still accepts the legacy raw next_batch body", async () => {
		const { client, saveCalls } = await startHarness(null);
		client.emit("sync", "SYNCING", "PREPARED", { next_batch: "legacy_token" });
		await waitFor(() => expect(saveCalls).toEqual(["legacy_token"]));
	});

	it("saves once per distinct cursor and skips repeats", async () => {
		const { client, saveCalls } = await startHarness(null);
		client.emit("sync", "SYNCING", "PREPARED", { nextSyncToken: "s_1" });
		client.emit("sync", "SYNCING", "SYNCING", { nextSyncToken: "s_1" });
		client.emit("sync", "SYNCING", "SYNCING", { nextSyncToken: "s_2" });
		await waitFor(() => expect(saveCalls).toEqual(["s_1", "s_2"]));
	});

	it("surfaces a persistence failure instead of silently dropping the cursor", async () => {
		const { client, onLog } = await startHarness(null, async () => {
			throw new Error("disk full");
		});
		client.emit("sync", "SYNCING", "PREPARED", { nextSyncToken: "s_1" });
		await waitFor(() => expect(onLog).toHaveBeenCalledWith("failed to persist sync token: disk full", "error"));
	});

	it("does not treat a sync error state as connected or token-bearing", async () => {
		const { client, saveCalls, onLog } = await startHarness(null);
		client.emit("sync", "ERROR", "SYNCING", { error: new Error("boom"), nextSyncToken: "s_error" });
		await Promise.resolve();
		expect(saveCalls).toEqual([]);
		expect(onLog).not.toHaveBeenCalled();
	});

	it("ignores removed timeline events", async () => {
		const { client, inbound } = await startHarness("s_saved");
		client.emit("timeline", timelineEvent({ id: "$removed", ts: Date.now() }), null, false, true);
		client.emit("timeline", timelineEvent({ id: "$kept", ts: Date.now() }), null, false, false);
		await waitFor(() => expect(inbound).toHaveLength(1));
		expect(inbound[0]?.eventId).toBe("$kept");
	});

	it("survives transient RECONNECTING before PREPARED and fails fast on M_UNKNOWN_TOKEN or stop", async () => {
		const listeners = new Map<string, Handler[]>();
		const onceListeners = new Map<string, Handler[]>();
		const asyncClient = {
			on: (event: string, handler: Handler) => {
				listeners.set(event, [...(listeners.get(event) ?? []), handler]);
			},
			off: (event: string, handler: Handler) => {
				listeners.set(event, (listeners.get(event) ?? []).filter((h) => h !== handler));
				onceListeners.set(event, (onceListeners.get(event) ?? []).filter((h) => h !== handler));
			},
			once: (event: string, handler: Handler) => {
				onceListeners.set(event, [...(onceListeners.get(event) ?? []), handler]);
			},
			startClient: vi.fn(async () => {}),
			stopClient: vi.fn(async () => {}),
			emit: (event: string, ...args: unknown[]) => {
				for (const h of listeners.get(event) ?? []) h(...args);
				const pending = onceListeners.get(event) ?? [];
				onceListeners.set(event, []);
				for (const h of pending) h(...args);
			},
		};
		mocks.sdk.createClient.mockReturnValue(asyncClient);

		const adapter = new MatrixJsSdkAdapter({
			load: vi.fn(async () => null),
			save: vi.fn(async () => {}),
			reset: vi.fn(async () => {}),
		});
		const startPromise = adapter.start(config(), {
			onMembership: () => {},
			onMessage: () => {},
		} as unknown as MatrixAdapterCallbacks);
		await waitFor(() => expect(asyncClient.startClient).toHaveBeenCalledTimes(1));
		asyncClient.emit("sync", "RECONNECTING", null, { error: new Error("transient") });
		asyncClient.emit("sync", "PREPARED", "RECONNECTING", { nextSyncToken: "s_ok" });
		await expect(startPromise).resolves.toBeUndefined();
		await adapter.stop();

		const badStart = adapter.start(config(), {
			onMembership: () => {},
			onMessage: () => {},
		} as unknown as MatrixAdapterCallbacks);
		await waitFor(() => expect(asyncClient.startClient).toHaveBeenCalledTimes(2));
		asyncClient.emit("sync", "ERROR", null, { error: { errcode: "M_UNKNOWN_TOKEN" } });
		await expect(badStart).rejects.toThrow(/M_UNKNOWN_TOKEN/);
		await adapter.stop();

		const stoppedStart = adapter.start(config(), {
			onMembership: () => {},
			onMessage: () => {},
		} as unknown as MatrixAdapterCallbacks);
		await waitFor(() => expect(asyncClient.startClient).toHaveBeenCalledTimes(3));
		await adapter.stop();
		await expect(stoppedStart).rejects.toThrow(/stopped before sync reached prepared/);
	});
});

describe("MatrixJsSdkAdapter fresh-initial-sync replay guard", () => {
	it("marks pre-start history from a tokenless fresh sync as historical", async () => {
		const { client, inbound } = await startHarness(null);
		const startedAtMs = Date.now();
		client.emit("timeline", timelineEvent({ id: "$old", ts: startedAtMs - 60_000 }), null, false);
		client.emit("timeline", timelineEvent({ id: "$new", ts: startedAtMs + 5_000 }), null, false);
		await waitFor(() => expect(inbound).toHaveLength(2));
		expect(inbound[0]).toMatchObject({ eventId: "$old", isHistorical: true });
		expect(inbound[1]).toMatchObject({ eventId: "$new", isHistorical: false });
	});

	it("suppresses a consumed ID even if the server replays it, but keeps unread downtime mail", async () => {
		const { client, adapter, saveFn, inbound } = await startHarness("s_saved", undefined, undefined, ["$old"]);
		const ts = Date.now() - 90_000;
		client.emit("timeline", timelineEvent({ id: "$old", ts }), null, false);
		client.emit("timeline", timelineEvent({ id: "$unread", ts }), null, false);
		await waitFor(() => expect(inbound.map((event) => [event.eventId, event.isHistorical])).toEqual([["$unread", false]]));
		await adapter.flushCursor(["$unread"]);
		expect(saveFn).toHaveBeenCalledExactlyOnceWith({ nextBatch: "s_saved", consumedEventIds: ["$old", "$unread"] });
	});

	it("bounds the persisted replay window and forgets oldest IDs first", async () => {
		const { adapter, saveFn } = await startHarness("s_saved");
		const events = Array.from({ length: MAX_SYNC_CONSUMED_IDS + 1 }, (_, i) => `$event${i}`);
		await adapter.flushCursor(events);
		expect(saveFn).toHaveBeenCalledExactlyOnceWith({ nextBatch: "s_saved", consumedEventIds: events.slice(1) });
	});

	it("delivers mail that arrived while the process was down when a cursor was saved", async () => {
		const { client, inbound, load } = await startHarness("s_saved");
		expect(load).toHaveBeenCalled();
		const startedAtMs = Date.now();
		client.emit("timeline", timelineEvent({ id: "$downtime", ts: startedAtMs - 90_000 }), null, false);
		await waitFor(() => expect(inbound).toHaveLength(1));
		expect(inbound[0]).toMatchObject({ eventId: "$downtime", isHistorical: false });
	});
});

describe("MatrixJsSdkAdapter held cursor on a busy turn", () => {
	it("holds cursor while a timeline callback is in flight and through shutdown", async () => {
		const delayed = deferred();
		const { client, adapter, inbound, saveFn } = await startHarness("s_saved", undefined, () => true, [], () => delayed.promise);
		client.emit("timeline", timelineEvent({ id: "$slow", ts: Date.now() }), null, false);
		client.emit("sync", "SYNCING", "PREPARED", { nextSyncToken: "s_after_slow" });
		await waitFor(() => expect(inbound).toHaveLength(1));
		expect(saveFn).not.toHaveBeenCalled();
		const stop = adapter.stop();
		delayed.resolve();
		await stop;
		expect(saveFn).not.toHaveBeenCalled();
	});

	it("flushes after pending callbacks finish if nothing was buffered", async () => {
		const delayed = deferred();
		const { client, adapter, inbound, saveFn } = await startHarness("s_saved", undefined, () => true, [], () => delayed.promise);
		client.emit("timeline", timelineEvent({ id: "$ignored", ts: Date.now() }), null, false);
		client.emit("sync", "SYNCING", "PREPARED", { nextSyncToken: "s_after_ignored" });
		await waitFor(() => expect(inbound).toHaveLength(1));
		expect(saveFn).not.toHaveBeenCalled();
		delayed.resolve();
		await waitFor(() => expect(saveFn).toHaveBeenCalledExactlyOnceWith({ nextBatch: "s_after_ignored", consumedEventIds: [] }));
		await adapter.stop();
	});

	it("holds the cursor while unread messages are buffered and flushes on drain", async () => {
		let drained = false;
		const { client, saveCalls, adapter } = await startHarness(null, undefined, () => drained);
		client.emit("sync", "SYNCING", "PREPARED", { nextSyncToken: "s_busy" });
		await Promise.resolve();
		expect(saveCalls).toEqual([]);

		client.emit("sync", "SYNCING", "SYNCING", { nextSyncToken: "s_busy" });
		await Promise.resolve();
		expect(saveCalls).toEqual([]);

		drained = true;
		await adapter.flushCursor();
		expect(saveCalls).toEqual(["s_busy"]);
	});

	it("flushing twice does not rewrite the same cursor", async () => {
		const { client, saveFn, adapter } = await startHarness(null, undefined, () => true);
		client.emit("sync", "SYNCING", "PREPARED", { nextSyncToken: "s_1" });
		await waitFor(() => expect(saveFn).toHaveBeenCalledTimes(1));
		await adapter.flushCursor();
		expect(saveFn).toHaveBeenCalledTimes(1);
	});

	it("does not advance past a cursor that is still unread when a new sync arrives", async () => {
		let drained = false;
		const { client, saveCalls } = await startHarness(null, undefined, () => drained);
		client.emit("sync", "SYNCING", "PREPARED", { nextSyncToken: "s_1" });
		client.emit("sync", "SYNCING", "SYNCING", { nextSyncToken: "s_2" });
		await Promise.resolve();
		expect(saveCalls).toEqual([]);
		drained = true;
		client.emit("sync", "SYNCING", "SYNCING", { nextSyncToken: "s_3" });
		await waitFor(() => expect(saveCalls).toEqual(["s_3"]));
	});
});

describe("Matrix unread across real shutdown handlers", () => {
	it.each(["Hub first", "Matrix first", "Hub first with overlapping media", "Hub first with default outbound"])(
		"preserves unread and refetches it when %s",
		async (order) => {
			const media = order.endsWith("media");
			const outbound = order.endsWith("outbound");
			const matrixFirst = order === "Matrix first";
			const dir = mkdtempSync(join(tmpdir(), "matrix-shutdown-test-"));
			const handlers = new Map<string, Handler>();
			const sendUserMessage = vi.fn();
			type MessagingTool = (...args: unknown[]) => Promise<{ isError?: boolean; details: { messages: InboundMessage[]; reference?: string } }>;
			const tools = new Map<string, MessagingTool>();
			const api = {
				on: (name: string, handler: Handler) => { handlers.set(name, handler); },
				registerTool: (tool: { name: string; execute: MessagingTool }) => { tools.set(tool.name, tool.execute); },
				registerCommand: vi.fn(),
				sendUserMessage,
			} as unknown as ExtensionAPI;
			const context = { cwd: dir, hasUI: true, isProjectTrusted: () => true, ui: { setStatus: vi.fn(), notify: vi.fn() } };
			const settings = {
				homeserver: "https://matrix.example.org",
				userId: "@bot:example.org",
				roomId: "!room:example.org",
				trustedSenders: ["@jim:example.org"],
				accessTokenEnv: "FIXTURE_MATRIX_TOKEN",
				storagePath: join(dir, "sync"),
				attachmentCachePath: join(dir, "cache"),
			};
			const store = new FileSyncStateStore({
				storagePath: settings.storagePath,
				binding: [settings.homeserver, settings.userId, settings.roomId, ""],
			});
			const checkpoint = { nextBatch: "s_before", consumedEventIds: [] };
			let cancelled = false;
			vi.stubEnv("FIXTURE_MATRIX_TOKEN", "synthetic");
			vi.stubEnv("PI_MATRIX_DISABLED", undefined);
			vi.stubEnv("PI_PANOPTICON_PARENT_ID", undefined);
			if (outbound) vi.stubEnv("HOME", dir);
			try {
				mkdirSync(join(dir, ".pi"));
				writeFileSync(join(dir, ".pi", "settings.json"), JSON.stringify({ "pi-matrix": settings }));
				await store.save(checkpoint);
				installMatrixExtension(api);
				const start = async (restart = false) => {
					const sdk = createFakeClient();
					mocks.sdk.createClient.mockReturnValue(sdk);
					await handlers.get("session_start")?.({}, context);
					await expect(mocks.sdk.createClient.mock.lastCall?.[0].store.getSavedSyncToken()).resolves.toBe("s_before");
					if (media) {
						const content = {
							msgtype: "m.image",
							body: "fixture.png",
							url: "mxc://example.org/media",
							info: { mimetype: "image/png" },
						};
						const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGMQdF0FAAFrAQGFEEtJAAAAAElFTkSuQmCC", "base64");
						const bytes = restart ? new Uint8Array(png) : new ReadableStream({ cancel() { cancelled = true; } });
						const fetchFixture = vi.fn(async () => new Response(bytes, { headers: { "content-type": "image/png" } }));
						vi.stubGlobal("fetch", fetchFixture);
						sdk.emit("timeline", timelineEvent({ id: "$media", ts: Date.now() - 1000, content }), null, false);
						sdk.emit("sync", "SYNCING", "PREPARED", { nextSyncToken: "s_media" });
						await waitFor(() => expect(fetchFixture).toHaveBeenCalledTimes(1));
						if (!restart) {
							expect(getChannel("matrix").pendingCount("")).toBe(0);
							expect(await store.load()).toEqual(checkpoint);
						}
					}
					sdk.emit("timeline", timelineEvent({ id: "$unread", ts: Date.now() - 1000 }), null, false);
					sdk.emit("sync", "SYNCING", "PREPARED", { nextSyncToken: "s_after" });
					await waitFor(() => expect(getChannel("matrix").pendingCount("")).toBe(restart && media ? 2 : 1));
					return getChannel("matrix");
				};
				const transport = await start();
				const hub = createMessaging({ send: transport, broadcast: transport })(
					api,
					{ getRecord: () => ({ id: "fixture" }), updatePendingMessages: vi.fn() } as unknown as Registry,
				);
				try {
					if (!matrixFirst) await hub.drainAll();
					await handlers.get("session_shutdown")?.();
					if (matrixFirst) await hub.drainAll();
					expect(sendUserMessage).not.toHaveBeenCalled();
					if (media) expect(cancelled).toBe(true);
					expect(await store.load()).toEqual(checkpoint);
					await start(true);
					const read = tools.get("message_read");
					if (!read) throw new Error("message_read was not registered");
					const received = (await read()).details.messages;
					const consumedEventIds = received.map((message) => message.id);
					expect([...consumedEventIds].sort()).toEqual(media ? ["$media", "$unread"] : ["$unread"]);
					if (media) {
						expect(received.find((message) => message.id === "$media")?.attachments?.[0]?.localPath).toContain(settings.attachmentCachePath);
					}
					const durable = { nextBatch: "s_after", consumedEventIds };
					await waitFor(async () => expect(await store.load()).toEqual(durable));
					if (outbound) {
						const loaded = loadMatrixConfig(join(dir, ".pi", "settings.json"));
						const outbox = loaded && matrixOutboxFor(loaded);
						if (!outbox) throw new Error("fixture has no default outbox");
						mkdirSync(outbox.directory, { recursive: true, mode: 0o700 });
						const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGMQdF0FAAFrAQGFEEtJAAAAAElFTkSuQmCC", "base64");
						writeFileSync(join(outbox.directory, "fixture.png"), png, { mode: 0o600 });
						const requests: string[] = [];
						vi.stubGlobal("fetch", async (input: string | URL, init: RequestInit) => {
							const url = new URL(String(input));
							const parts = decodeURIComponent(url.pathname).split("/");
							expect(url.origin).toBe(settings.homeserver);
							expect(init.redirect).toBe("error");
							if (parts.at(-1) === "whoami") { requests.push("whoami"); return Response.json({ user_id: settings.userId }); }
							if (parts.at(-1) === "state") {
								expect(parts[5]).toBe(settings.roomId);
								requests.push("state");
								return Response.json([
									{ type: "m.room.join_rules", state_key: "", content: { join_rule: "invite" } },
									...[settings.userId, outbox.recipient].map((state_key) => ({
										type: "m.room.member",
										state_key,
										content: { membership: "join" },
									})),
								]);
							}
							if (parts.at(-1) === "upload") {
								requests.push("upload");
								expect(Buffer.from(init.body as Uint8Array)).toEqual(png);
								return Response.json({ content_uri: "mxc://example.org/synthetic" });
							}
							expect(parts.slice(4, 8)).toEqual(["rooms", settings.roomId, "send", "m.room.message"]);
							expect(JSON.parse(String(init.body))).toMatchObject({ msgtype: "m.image", body: "fixture.png" });
							requests.push("send");
							return Response.json({ event_id: "$synthetic-outbound" });
						});
						const send = tools.get("message_send");
						if (!send) throw new Error("message_send was not registered");
						const explicit = { channel: "matrix", replyToEvent: "$unread", message: "reply" };
						expect((await send("fixture", { ...explicit, attachment: "fixture.png" })).isError).toBe(true);
						const reply = vi.spyOn(getChannel("matrix"), "replyToEvent").mockResolvedValueOnce({ accepted: true, immediate: true });
						expect((await send("fixture", explicit)).isError).toBeFalsy();
						expect(reply).toHaveBeenCalledExactlyOnceWith("reply", "$unread");
						reply.mockRestore();
						const result = await send("fixture", { channel: "matrix", attachment: "fixture.png" });
						expect(result.isError).toBeFalsy();
						expect(result.details.reference).toBe("$synthetic-outbound");
						expect(requests).toEqual(["whoami", "state", "upload", "state", "send"]);
						expect(await store.load()).toEqual(durable);
					}
				} finally { hub.dispose(); }
			} finally {
				await handlers.get("session_shutdown")?.();
				vi.unstubAllEnvs();
				vi.unstubAllGlobals();
				rmSync(dir, { recursive: true, force: true });
			}
		},
	);
});

describe("MatrixTransport drain signal", () => {
	it("tells the client to flush its held cursor with consumed IDs once messages are read", () => {
		const noteInboundConsumed = vi.fn();
		const fakeClient = { noteInboundConsumed } as unknown as MatrixBridgeClient;
		const transport = new MatrixTransport(fakeClient, "matrix");
		transport.pushInbound({
			roomId: "!room:example.org",
			senderMxid: "@jim:example.org",
			body: "hello",
			eventId: "$evt",
			timestampMs: Date.now(),
		});
		const messages = transport.receive("");
		expect(messages).toHaveLength(1);
		expect(noteInboundConsumed).toHaveBeenCalledExactlyOnceWith("!room:example.org", ["$evt"]);
	});

	it("does not signal a flush when there was nothing buffered", () => {
		const noteInboundConsumed = vi.fn();
		const fakeClient = { noteInboundConsumed } as unknown as MatrixBridgeClient;
		const transport = new MatrixTransport(fakeClient, "matrix");
		expect(transport.receive("")).toEqual([]);
		expect(noteInboundConsumed).not.toHaveBeenCalled();
	});

	it("exposes flushCursor through MatrixBridgeClient to the adapter", async () => {
		const flushCursor = vi.fn(async () => {});
		const bridge = new MatrixBridgeClient(
			config(),
			{ flushCursor } as unknown as MatrixClientAdapter,
		);
		bridge.noteInboundConsumed("!room:example.org", ["$evt"]);
		await waitFor(() => expect(flushCursor).toHaveBeenCalledExactlyOnceWith(["$evt"]));
	});

	it("skips shutdown drains so exiting sessions do not discard unread mail or advance the cursor", () => {
		const transport = new MatrixTransport({} as MatrixBridgeClient, "matrix");
		expect(transport.skipDuringShutdown).toBe(true);
	});
});
