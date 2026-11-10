/**
 * Cursor persistence against the Matrix callback queue and the shutdown window.
 *
 * 1. A deeper pending queue (12 events vs bound 8: 8 active, 4 pending) holds
 *    the cursor through partial release and flush, and persists only after the
 *    queue has drained.
 * 2. A sync during stop()'s closeAndDrain must not persist; the pending event is
 *    delivered by the drain, and the held token persists only via a later flush.
 * 3. During stop()'s client-shutdown gap the callback set is already closed, so
 *    a late timeline event is refused. Its token must then stay unpersisted (a
 *    restart re-syncs the refused event) instead of advancing past it. This
 *    loss window pre-dates the queue gate; the refusal marker closes it.
 */
import { describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
	sdk: {
		MemoryStore: class {
			setSyncToken(_token: string) {}
		},
		createClient: vi.fn(),
		ClientEvent: { Sync: "sync" },
		RoomMemberEvent: { Membership: "membership" },
		RoomEvent: { Timeline: "timeline" },
	},
}));

vi.mock("matrix-js-sdk", () => mocks.sdk);

import { MatrixJsSdkAdapter } from "../js-sdk-adapter.js";
import type { MatrixAdapterCallbacks, MatrixInboundEvent } from "../adapter.js";
import type { MatrixConfig } from "../types.js";

type Handler = (...args: unknown[]) => unknown;

interface FakeClient {
	on: (event: string, handler: Handler) => void;
	off: (event: string, handler: Handler) => void;
	once: (event: string, handler: Handler) => void;
	startClient: () => Promise<void>;
	stopClient: () => Promise<void>;
	emit: (event: string, ...args: unknown[]) => void;
}

function createFakeClient(onStopClient?: (emit: (event: string, ...args: unknown[]) => void) => void): FakeClient {
	const listeners = new Map<string, Handler[]>();
	const emit = (event: string, ...args: unknown[]) => {
		for (const handler of listeners.get(event) ?? []) handler(...args);
	};
	return {
		on: (event, handler) => {
			listeners.set(event, [...(listeners.get(event) ?? []), handler]);
		},
		off: (event, handler) => {
			listeners.set(event, (listeners.get(event) ?? []).filter((h) => h !== handler));
		},
		once: (event, handler) => {
			if (event === "sync") handler("PREPARED");
		},
		startClient: async () => {},
		stopClient: onStopClient
			? async () => {
					onStopClient(emit);
				}
			: async () => {},
		emit,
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
	onStopClient?: (emit: (event: string, ...args: unknown[]) => void) => void,
	onMessageOverride?: (event: MatrixInboundEvent) => void | Promise<void>,
) {
	const client = createFakeClient(onStopClient);
	mocks.sdk.createClient.mockReturnValue(client);
	const saveCalls: string[] = [];
	const saveFn = vi.fn(async (token: string) => {
		saveCalls.push(token);
	});
	const adapter = new MatrixJsSdkAdapter(
		{
			load: vi.fn(async () => savedToken),
			save: saveFn,
			reset: vi.fn(async () => {}),
		},
		// No canPersistCursor: this probe isolates the task-set and refusal gates.
		{},
	);
	const inbound: MatrixInboundEvent[] = [];
	const onLog = vi.fn();
	const callbacks = {
		onMembership: () => {},
		onMessage: (event: MatrixInboundEvent) => {
			inbound.push(event);
			return onMessageOverride?.(event);
		},
		onLog,
	} as unknown as MatrixAdapterCallbacks;
	await adapter.start(config(), callbacks);
	return { adapter, client, saveFn, saveCalls, inbound, onLog };
}

async function settle(): Promise<void> {
	for (let i = 0; i < 6; i += 1) await Promise.resolve();
}

describe("cursor persistence vs the callback queue and shutdown window", () => {
	it("holds a deeper pending queue (12 events, 4 behind the bound) through sync and flush", async () => {
		const gates: Array<() => void> = [];
		const { client, adapter, saveCalls, inbound } = await startHarness(
			null,
			undefined,
			() => new Promise<void>((resolve) => {
				gates.push(resolve);
			}),
		);
		for (let index = 0; index < 12; index += 1) {
			client.emit("timeline", timelineEvent({ id: `$${index}`, ts: Date.now() }), null, false);
		}
		expect(inbound).toHaveLength(0); // all 12 are active-or-pending, none buffered
		client.emit("sync", "SYNCING", "PREPARED", { nextSyncToken: "s_deep" });
		await settle();
		expect(saveCalls).toEqual([]);

		await adapter.flushCursor();
		expect(saveCalls).toEqual([]);

		// Partial release: 4 of 8 actives finish, 4 pendings dispatch but are
		// still gated; the queue is non-empty, so the token must stay held.
		for (let i = 0; i < 4; i += 1) {
			gates.shift()?.();
			await settle();
		}
		await adapter.flushCursor();
		expect(saveCalls).toEqual([]);

		// Release everything; after full drain the held token is durable.
		while (gates.length > 0) {
			gates.shift()?.();
			await settle();
		}
		await vi.waitFor(async () => {
			await adapter.flushCursor();
			expect(saveCalls).toEqual(["s_deep"]);
		});
		expect(inbound).toHaveLength(12);
	});

	it("closeAndDrain window: sync during stop()'s drain never persists; drain delivers the pending event", async () => {
		const gates: Array<() => void> = [];
		const { client, adapter, saveCalls, inbound } = await startHarness(
			null,
			undefined,
			() => new Promise<void>((resolve) => {
				gates.push(resolve);
			}),
		);
		for (let index = 0; index < 9; index += 1) {
			client.emit("timeline", timelineEvent({ id: `$${index}`, ts: Date.now() }), null, false);
		}
		const stopPromise = adapter.stop();
		// stop() has closed the task set (accepting=false) and is awaiting the
		// drain. A sync that lands in this window must not persist anything.
		client.emit("sync", "SYNCING", "PREPARED", { nextSyncToken: "s_drain" });
		await settle();
		expect(saveCalls).toEqual([]);

		while (gates.length > 0) {
			gates.shift()?.();
			await settle();
		}
		await stopPromise;
		expect(saveCalls).toEqual([]); // nothing persisted during or by the drain
		expect(inbound).toHaveLength(9); // the pending 9th was delivered, not dropped

		await adapter.flushCursor();
		expect(saveCalls).toEqual(["s_drain"]);
	});

	it("stop() gap: a refused shutdown-window event holds its cursor instead of advancing past it", async () => {
		const { adapter, saveCalls, inbound, onLog } = await startHarness(null, (emit) => {
			// An in-flight /sync response lands as the client stops. The task
			// set is already closed, so the timeline event is refused; the sync
			// token faces an idle set and an empty buffer, but the refusal must
			// keep it unpersisted or a restart never re-delivers $late.
			emit("timeline", timelineEvent({ id: "$late", ts: Date.now() }), null, false);
			emit("sync", "SYNCING", "PREPARED", { nextSyncToken: "s_late" });
		});
		await adapter.stop();
		await settle();
		expect(inbound).toHaveLength(0); // $late was dropped by the closed set
		expect(
			onLog.mock.calls.some(([text]) => String(text).includes("event dropped: callback queue overflow")),
		).toBe(true);
		expect(saveCalls).toEqual([]);
		// A post-stop flush is refused for the same reason.
		await adapter.flushCursor();
		expect(saveCalls).toEqual([]);
	});
});
