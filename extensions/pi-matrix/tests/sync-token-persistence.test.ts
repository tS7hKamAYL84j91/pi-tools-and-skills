/**
 * Matrix sync cursor persistence + fresh-initial-sync replay guard.
 *
 * Live bug being pinned here: matrix-js-sdk (v41) emits `ISyncStateData`
 * ({oldSyncToken, nextSyncToken, catchingUp}) on ClientEvent.Sync, not the raw
 * /sync body's `next_batch`. A binder that only reads `next_batch` never saves a
 * cursor, so every restart re-syncs from the beginning and re-delivers recent
 * history as if it were new mail.
 */

import { describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
	lastStore: undefined as
		| {
			token: string | null;
			setSyncToken: (token: string) => void;
			getSyncToken: () => string | null;
			getSavedSyncToken: () => Promise<string | null>;
		}
		| undefined,
	sdk: {
		MemoryStore: class {
			token: string | null = null;
			constructor() {
				mocks.lastStore = this;
			}
			setSyncToken(token: string) {
				this.token = token;
			}
			getSyncToken() {
				return this.token;
			}
			getSavedSyncToken(): Promise<string | null> {
				return Promise.resolve(null);
			}
		},
		createClient: vi.fn(),
		ClientEvent: { Sync: "sync" },
		RoomMemberEvent: { Membership: "membership" },
		RoomEvent: { Timeline: "timeline" },
	},
}));

vi.mock("matrix-js-sdk", () => mocks.sdk);

import { MatrixJsSdkAdapter } from "../js-sdk-adapter.js";
import { MatrixBridgeClient } from "../client.js";
import { MatrixTransport } from "../transport.js";
import type { MatrixAdapterCallbacks, MatrixClientAdapter, MatrixInboundEvent } from "../adapter.js";
import type { MatrixConfig } from "../types.js";

const waitFor = <T>(fn: () => T | Promise<T>) => vi.waitFor(fn, { interval: 1 });

type Handler = (...args: unknown[]) => unknown;

interface FakeClient {
	on: (event: string, handler: Handler) => void;
	off: (event: string, handler: Handler) => void;
	once: (event: string, handler: Handler) => void;
	startClient: () => Promise<void>;
	stopClient: () => Promise<void>;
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
		// waitForPrepared registers a once-handler right after startClient.
		once: (event, handler) => {
			if (event === "sync") handler("PREPARED");
		},
		startClient: async () => {},
		stopClient: async () => {},
		emit: (event, ...args) => {
			for (const handler of listeners.get(event) ?? []) handler(...args);
		},
	};
}

function config(): MatrixConfig {
	// No roomId: unbound bootstrap, so start() does not attempt joins.
	return {
		homeserver: "https://matrix.example.org",
		accessToken: "fake-token-not-a-live-secret",
		userId: "@bot:example.org",
		trustedSenders: ["@jim:example.org"],
	} as unknown as MatrixConfig;
}

function timelineEvent(options: { id: string; ts: number; sender?: string }) {
	return {
		getType: () => "m.room.message",
		getSender: () => options.sender ?? "@jim:example.org",
		getStatus: () => undefined,
		getRoomId: () => "!room:example.org",
		getId: () => options.id,
		getTs: () => options.ts,
		event: { content: { msgtype: "m.text", body: "hello" } },
	};
}

async function startHarness(
	savedToken: string | null,
	save?: (token: string) => Promise<void>,
	canPersistCursor?: () => boolean,
) {
	const client = createFakeClient();
	mocks.sdk.createClient.mockReturnValue(client);
	const saveCalls: string[] = [];
	const saveFn = vi.fn(async (token: string) => {
		saveCalls.push(token);
		await save?.(token);
	});
	const load = vi.fn(async () => savedToken);
	const adapter = new MatrixJsSdkAdapter(
		{
			load,
			save: saveFn,
			reset: vi.fn(async () => {}),
		},
		canPersistCursor ? { canPersistCursor } : {},
	);
	const inbound: MatrixInboundEvent[] = [];
	const onLog = vi.fn();
	const callbacks = {
		onMembership: () => {},
		onMessage: (event: MatrixInboundEvent) => {
			inbound.push(event);
		},
		onLog,
	} as unknown as MatrixAdapterCallbacks;
	await adapter.start(config(), callbacks);
	return { adapter, client, saveFn, saveCalls, load, inbound, onLog };
}

describe("MatrixJsSdkAdapter sync cursor persistence", () => {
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
		await waitFor(() =>
			expect(onLog).toHaveBeenCalledWith("failed to persist sync token: disk full", "error"),
		);
	});

	it("does not treat a sync error state as connected or token-bearing", async () => {
		const { client, saveCalls, onLog } = await startHarness(null);
		client.emit("sync", "ERROR", "SYNCING", { error: new Error("boom"), nextSyncToken: "s_error" });
		await Promise.resolve();
		expect(saveCalls).toEqual([]);
		expect(onLog).not.toHaveBeenCalled();
	});

	it("wires getSavedSyncToken on MemoryStore so matrix-js-sdk resumes from the saved cursor", async () => {
		await startHarness("s_resumed");
		expect(mocks.lastStore?.getSyncToken()).toBe("s_resumed");
		expect(await mocks.lastStore?.getSavedSyncToken()).toBe("s_resumed");

		await startHarness(null);
		expect(mocks.lastStore?.getSyncToken()).toBeNull();
		expect(await mocks.lastStore?.getSavedSyncToken()).toBeNull();
	});

	it("holds the sync cursor while async timeline callbacks are in flight and flushes when done", async () => {
		let releaseMessage!: () => void;
		const inFlight = new Promise<void>((resolve) => {
			releaseMessage = resolve;
		});
		const client = createFakeClient();
		mocks.sdk.createClient.mockReturnValue(client);
		const saveCalls: string[] = [];
		let unread = 0;
		const adapter = new MatrixJsSdkAdapter(
			{
				load: vi.fn(async () => "s_saved"),
				save: vi.fn(async (token: string) => {
					saveCalls.push(token);
				}),
				reset: vi.fn(async () => {}),
			},
			{ canPersistCursor: () => unread === 0 },
		);
		await adapter.start(config(), {
			onMembership: () => {},
			onMessage: async () => {
				await inFlight;
				unread = 1;
			},
		} as unknown as MatrixAdapterCallbacks);

		// SDK emits Timeline and Sync in the same turn before async onMessage completes.
		client.emit("timeline", timelineEvent({ id: "$evt1", ts: Date.now() }), null, false);
		client.emit("sync", "SYNCING", "PREPARED", { nextSyncToken: "s_after_evt1" });
		await new Promise((resolve) => setImmediate(resolve));
		expect(saveCalls).toEqual([]);

		// Completing onMessage buffers unread mail, so the cursor must stay held until drained.
		releaseMessage();
		await new Promise((resolve) => setImmediate(resolve));
		expect(saveCalls).toEqual([]);

		// Once message_read drains the buffer, flushCursor persists the held token.
		unread = 0;
		await adapter.flushCursor();
		expect(saveCalls).toEqual(["s_after_evt1"]);
		await adapter.stop();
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

		// Fatal M_UNKNOWN_TOKEN rejects immediately instead of waiting for the 30s timeout.
		const badStart = adapter.start(config(), {
			onMembership: () => {},
			onMessage: () => {},
		} as unknown as MatrixAdapterCallbacks);
		await waitFor(() => expect(asyncClient.startClient).toHaveBeenCalledTimes(2));
		asyncClient.emit("sync", "ERROR", null, { error: { errcode: "M_UNKNOWN_TOKEN" } });
		await expect(badStart).rejects.toThrow(/M_UNKNOWN_TOKEN/);
		await adapter.stop();

		// Calling stop() mid-startup rejects waitForPrepared immediately without leaking the timer.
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

	it("delivers mail that arrived while the process was down when a cursor was saved", async () => {
		const { client, inbound, load } = await startHarness("s_saved");
		expect(load).toHaveBeenCalled();
		const startedAtMs = Date.now();
		client.emit("timeline", timelineEvent({ id: "$downtime", ts: startedAtMs - 90_000 }), null, false);
		await waitFor(() => expect(inbound).toHaveLength(1));
		// A resumed cursor means the SDK already skipped history: this is new mail.
		expect(inbound[0]).toMatchObject({ eventId: "$downtime", isHistorical: false });
	});
});

describe("MatrixJsSdkAdapter held cursor on a busy turn", () => {
	it("holds the cursor while unread messages are buffered and flushes on drain", async () => {
		let drained = false;
		const { client, saveCalls, adapter } = await startHarness(null, undefined, () => drained);
		client.emit("sync", "SYNCING", "PREPARED", { nextSyncToken: "s_busy" });
		await Promise.resolve();
		expect(saveCalls).toEqual([]);

		// Same cursor again while still busy: still nothing durable.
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

describe("MatrixTransport drain signal", () => {
	it("tells the client to flush its held cursor once messages are read", () => {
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
		expect(noteInboundConsumed).toHaveBeenCalledExactlyOnceWith("!room:example.org");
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
		bridge.noteInboundConsumed("!room:example.org");
		await waitFor(() => expect(flushCursor).toHaveBeenCalledTimes(1));
	});

	it("skips shutdown drains so exiting sessions do not discard unread mail or advance the cursor", () => {
		const transport = new MatrixTransport({} as MatrixBridgeClient, "matrix");
		expect(transport.skipDuringShutdown).toBe(true);
	});
});
