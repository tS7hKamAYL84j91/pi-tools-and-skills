/**
 * Delivery tests for the notification ("poke") path.
 *
 * A poke is only useful if it reaches an idle AND a busy agent, and if a
 * notification that is never consumed (failed injection, model ends its turn
 * without message_read) is retried instead of staying stuck above the
 * notified count. All transports here are fakes; no Matrix/homeserver.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { InboundMessage, MessageTransport } from "../../lib/message-transport.js";
import type { AgentRecord } from "../../lib/agent-registry.js";
import { registerChannel, unregisterChannel } from "../../lib/message-transport.js";
import { MessagingCore } from "../../extensions/pi-agent-hub/messaging/messaging-core.js";
import type { Registry } from "../../extensions/pi-agent-hub/types.js";

const SELF: AgentRecord = {
	id: "self-1",
	name: "gm",
	pid: 111,
	cwd: "/tmp/gm",
	model: "fake/model",
	startedAt: Date.now() - 1000,
	heartbeat: Date.now(),
	status: "running",
};

function makeTransport(): MessageTransport & {
	push: (msg: InboundMessage) => void;
	pending: InboundMessage[];
} {
	const pending: InboundMessage[] = [];
	return {
		pending,
		push(msg) {
			pending.push(msg);
		},
		async send() {
			return { accepted: true, immediate: true };
		},
		receive() {
			const all = [...pending];
			pending.length = 0;
			return all;
		},
		ack() {},
		prune() {},
		init() {},
		pendingCount() {
			return pending.length;
		},
		cleanup() {},
	};
}

function makeRegistry(): Registry {
	return {
		selfId: SELF.id,
		getRecord: vi.fn(() => SELF),
		register: vi.fn(),
		unregister: vi.fn(),
		setStatus: vi.fn(),
		updateModel: vi.fn(),
		setTask: vi.fn(),
		setName: vi.fn(),
		updatePendingMessages: vi.fn(),
		setExternalPeers: vi.fn(),
		readAllPeers: vi.fn(() => [SELF]),
		flush: vi.fn(),
		isRootSession: vi.fn(() => true),
	} as unknown as Registry;
}

function makeContext(isIdle: boolean, hasPendingMessages = false): ExtensionContext {
	return {
		isIdle: vi.fn(() => isIdle),
		hasPendingMessages: vi.fn(() => hasPendingMessages),
		hasUI: false,
		cwd: "/tmp/gm",
		ui: { notify: vi.fn(), setStatus: vi.fn() },
	} as unknown as ExtensionContext;
}

let transport: ReturnType<typeof makeTransport>;
let sendUserMessage: ReturnType<typeof vi.fn>;
let core: MessagingCore;

beforeEach(() => {
	vi.useFakeTimers();
	vi.setSystemTime(new Date("2026-10-23T00:00:00Z"));
	transport = makeTransport();
	sendUserMessage = vi.fn();
	registerChannel("matrix", transport);
	core = new MessagingCore(
		{ sendUserMessage } as unknown as ExtensionAPI,
		makeRegistry(),
		{ send: transport, broadcast: transport, busySteerChannels: ["matrix"] },
	);
});

afterEach(() => {
	core.dispose();
	unregisterChannel("matrix");
	vi.useRealTimers();
});

function setContext(isIdle: boolean, hasPendingMessages = false): void {
	core.setContext(makeContext(isIdle, hasPendingMessages));
}

function pokeCount(): number {
	return sendUserMessage.mock.calls.length;
}

describe("message notification delivery", () => {
	it("pokes an idle agent immediately when a channel notifies", () => {
		setContext(true);
		transport.push({ id: "$1", from: "matrix:jim", text: "hi", ts: Date.now() });
		core.schedulePoke();
		vi.advanceTimersByTime(2_000);

		expect(pokeCount()).toBe(1);
		expect(sendUserMessage).toHaveBeenCalledWith(
			expect.stringContaining("1 new message"),
			{ deliverAs: "followUp" },
		);
	});

	it("steers a busy agent mid-run for chat mail, then counts exactly when idle", () => {
		setContext(false);
		transport.push({ id: "$1", from: "matrix:jim", text: "hi", ts: Date.now() });
		core.schedulePoke();
		vi.advanceTimersByTime(2_000);

		// A queued follow-up cannot be recalled and the running turn may still drain
		// this mail, so the busy notice carries no count that could go stale.
		expect(pokeCount()).toBe(1);
		expect(sendUserMessage.mock.calls[0]?.[0]).not.toMatch(/\d/);
		// The notice names only the opted-in channel; it does not hardcode one.
		expect(sendUserMessage.mock.calls[0]?.[0]).toContain("matrix");
		expect(sendUserMessage.mock.calls[0]?.[1]).toEqual({ deliverAs: "steer" });

		// The run settles with the mail unread: the idle path announces the exact count.
		setContext(true);
		core.pokeNow();
		expect(pokeCount()).toBe(2);
		expect(sendUserMessage.mock.calls[1]?.[0]).toContain("1 new message");
	});

	it("does not stack busy notices behind an already queued message", () => {
		setContext(false);
		transport.push({ id: "$1", from: "matrix:jim", text: "one", ts: Date.now() });
		core.schedulePoke();
		vi.advanceTimersByTime(2_000);
		expect(pokeCount()).toBe(1);

		// The notice is still queued; more mail must not queue another prompt.
		setContext(false, true);
		transport.push({ id: "$2", from: "matrix:jim", text: "two", ts: Date.now() });
		core.schedulePoke();
		vi.advanceTimersByTime(2_000);
		expect(pokeCount()).toBe(1);
	});

	it("one busy notice covers a burst, and a later chat batch may be noticed again", () => {
		setContext(false);
		transport.push({ id: "$1", from: "matrix:jim", text: "one", ts: Date.now() });
		transport.push({ id: "$2", from: "matrix:jim", text: "two", ts: Date.now() });
		core.schedulePoke();
		vi.advanceTimersByTime(2_000);
		expect(pokeCount()).toBe(1);

		// The notice was pulled by a turn and the model did not read; the run is
		// still going. Genuinely new mail is worth one more count-free notice.
		core.noteTurnBoundary();
		transport.push({ id: "$3", from: "matrix:jim", text: "three", ts: Date.now() });
		core.schedulePoke();
		vi.advanceTimersByTime(2_000);
		expect(pokeCount()).toBe(2);
		expect(sendUserMessage.mock.calls[1]?.[0]).not.toMatch(/\d/);
	});

	it("never re-announces mail the running turn already drained (issue 57)", () => {
		setContext(false);
		transport.push({ id: "$1", from: "matrix:jim", text: "hi", ts: Date.now() });
		core.schedulePoke();
		vi.advanceTimersByTime(2_000);
		// One count-free busy notice; no number can be wrong later.
		expect(pokeCount()).toBe(1);

		// The running turn reads and acknowledges the same mail.
		expect(core.drainAllChannels()).toHaveLength(1);
		core.noteTurnBoundary();
		core.schedulePoke();
		vi.advanceTimersByTime(120_000);

		// No additional reminder for a verified-empty inbox.
		expect(pokeCount()).toBe(1);
		expect(transport.pendingCount("")).toBe(0);
	});

	it("an announcement is not consumption: mail stays pending until message_read", () => {
		setContext(true);
		transport.push({ id: "$1", from: "matrix:jim", text: "hi", ts: Date.now() });
		core.schedulePoke();
		vi.advanceTimersByTime(2_000);

		expect(pokeCount()).toBe(1);
		expect(transport.pendingCount("")).toBe(1);
		expect(core.drainAllChannels()).toHaveLength(1);
		expect(transport.pendingCount("")).toBe(0);
	});

	it("does not stack one queued notification per arriving message", () => {
		setContext(true);
		transport.push({ id: "$1", from: "matrix:jim", text: "one", ts: Date.now() });
		core.schedulePoke();
		vi.advanceTimersByTime(2_000);

		transport.push({ id: "$2", from: "matrix:jim", text: "two", ts: Date.now() });
		core.schedulePoke();
		vi.advanceTimersByTime(5_000);

		expect(pokeCount()).toBe(1);
	});

	it("retries a notification that was never consumed", () => {
		setContext(true);
		transport.push({ id: "$1", from: "matrix:jim", text: "hi", ts: Date.now() });
		core.pokeNow();
		expect(pokeCount()).toBe(1);

		// Pending stays above zero: the model ended its turn without message_read.
		core.schedulePoke();
		vi.advanceTimersByTime(30_000);

		expect(pokeCount()).toBe(2);
	});

	it("pokes immediately again once the outstanding messages are read", () => {
		setContext(true);
		transport.push({ id: "$1", from: "matrix:jim", text: "hi", ts: Date.now() });
		core.pokeNow();
		expect(core.drainAllChannels()).toHaveLength(1);

		transport.push({ id: "$2", from: "matrix:jim", text: "again", ts: Date.now() });
		core.schedulePoke();
		vi.advanceTimersByTime(2_000);

		expect(pokeCount()).toBe(2);
		expect(sendUserMessage.mock.calls[1]?.[0]).toContain("1 new message");
	});

	it("bounds retries when notifications are never consumed (no duplicate reminders)", () => {
		// Reproduced the CASMI report: with mail pending and a model that never
		// reads, the old retry queued one reminder every 30s, so a later single
		// message_read drained the mail and the remaining reminder turns each saw
		// "No unread messages". Retries must be bounded while no turn has run.
		setContext(true);
		transport.push({ id: "$1", from: "matrix:jim", text: "hi", ts: Date.now() });
		core.pokeNow();
		for (let i = 0; i < 12; i += 1) {
			vi.advanceTimersByTime(31_000);
			core.schedulePoke();
		}
		// Old behaviour queued 13 reminders for the same unread mail in this window.
		expect(pokeCount()).toBeLessThanOrEqual(4);
		expect(pokeCount()).toBeGreaterThanOrEqual(1);
	});

	it("does not re-queue an unconsumed reminder after a turn boundary", () => {
		setContext(true);
		transport.push({ id: "$1", from: "matrix:jim", text: "hi", ts: Date.now() });
		core.pokeNow();
		expect(pokeCount()).toBe(1);

		// The queued reminder was pulled by a turn; the model chose not to read.
		core.noteTurnBoundary();
		for (let i = 0; i < 12; i += 1) {
			vi.advanceTimersByTime(31_000);
			core.schedulePoke();
		}
		expect(pokeCount()).toBe(1);
	});

	it("notifies once for genuinely new mail after an unconsumed reminder had its turn", () => {
		setContext(true);
		transport.push({ id: "$1", from: "matrix:jim", text: "one", ts: Date.now() });
		core.pokeNow();
		core.noteTurnBoundary();

		transport.push({ id: "$2", from: "matrix:jim", text: "two", ts: Date.now() });
		core.schedulePoke();
		vi.advanceTimersByTime(2_000);

		expect(pokeCount()).toBe(2);
		expect(sendUserMessage.mock.calls[1]?.[0]).toContain("2 new messages");
	});

	it("an empty read resets reminder state and leaves no stale poke", () => {
		setContext(true);
		// Nothing pending: an empty message_read must not arm any reminder.
		expect(core.drainAllChannels()).toHaveLength(0);
		for (let i = 0; i < 6; i += 1) {
			vi.advanceTimersByTime(31_000);
			core.schedulePoke();
		}
		expect(pokeCount()).toBe(0);

		// A genuine arrival afterwards still pokes promptly.
		transport.push({ id: "$1", from: "matrix:jim", text: "hi", ts: Date.now() });
		core.schedulePoke();
		vi.advanceTimersByTime(2_000);
		expect(pokeCount()).toBe(1);
	});

	it("does not poke when nothing is pending", () => {
		setContext(true);
		core.schedulePoke();
		vi.advanceTimersByTime(60_000);
		expect(pokeCount()).toBe(0);
	});

	it("recovers a busy notice injection failure and still reminds when idle", () => {
		setContext(false);
		transport.push({ id: "$1", from: "matrix:jim", text: "hi", ts: Date.now() });
		sendUserMessage.mockImplementationOnce(() => {
			throw new Error("compaction in progress");
		});
		core.pokeNow();
		expect(pokeCount()).toBe(1);

		// The failed notice is not recorded as announced; the idle path retries.
		setContext(true);
		core.pokeNow();
		expect(pokeCount()).toBe(2);
		expect(sendUserMessage.mock.calls[1]?.[0]).toContain("1 new message");
	});

	it("does not steer for agent-channel mail even when chat steering is enabled", () => {
		const agentTransport = makeTransport();
		registerChannel("agent", agentTransport);
		try {
			setContext(false);
			agentTransport.push({ id: "a1", from: "peer", text: "hi", ts: Date.now() });
			core.schedulePoke();
			vi.advanceTimersByTime(2_000);
			// Only "matrix" is opted in; peer mail must not interrupt the run.
			expect(pokeCount()).toBe(0);

			// The idle boundary still announces it with the exact count.
			setContext(true);
			core.pokeNow();
			expect(pokeCount()).toBe(1);
			expect(sendUserMessage.mock.calls[0]?.[0]).toContain("1 new message");
		} finally {
			unregisterChannel("agent");
		}
	});

	it("does not steer a busy agent when no chat channel is opted in", () => {
		core.dispose();
		core = new MessagingCore(
			{ sendUserMessage } as unknown as ExtensionAPI,
			makeRegistry(),
			{ send: transport, broadcast: transport },
		);
		setContext(false);
		transport.push({ id: "$1", from: "matrix:jim", text: "hi", ts: Date.now() });
		core.schedulePoke();
		vi.advanceTimersByTime(2_000);
		// Default stays fail-closed: mail waits for the idle boundary.
		expect(pokeCount()).toBe(0);
	});

	it("recovers when an idle reminder injection throws", () => {
		setContext(true);
		transport.push({ id: "$1", from: "matrix:jim", text: "hi", ts: Date.now() });
		sendUserMessage.mockImplementationOnce(() => {
			throw new Error("compaction in progress");
		});
		core.pokeNow();
		expect(pokeCount()).toBe(1);

		core.schedulePoke();
		vi.advanceTimersByTime(30_000);
		expect(pokeCount()).toBe(2);
	});

});
