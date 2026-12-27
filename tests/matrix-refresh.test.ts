import type { CallMembership } from "matrix-js-sdk/lib/matrixrtc/index.js";
import { expect, test, vi } from "vitest";
import { pairRefresh, type RefreshRole } from "../extensions/pi-matrix/voice-refresh.ts";

function member(role: RefreshRole, generation: number, createdTs = 10) {
	return { userId: role, memberId: role, deviceId: role, slotId: "m.call#ROOM", eventId: `${role}-${generation}`,
		isExpired: () => false, createdTs: () => createdTs, getAbsoluteExpiry: () => 100 + generation } as CallMembership;
}
function proof(role: RefreshRole) {
	return { role, previousEventId: `${role}-0`, eventId: `${role}-1`, createdTs: 10, expiresAt: 101 };
}
function setup() {
	const end = new AbortController();
	const hold = vi.fn(async (_held: boolean) => {});
	const initial = { caller: member("caller", 0), lead: member("lead", 0) };
	const refresh = pairRefresh(initial, end.signal, hold, () => end.abort(), () => true, () => Date.now() + 30000);
	return { end, hold, refresh, initial };
}

test("overlapping caller and lead replacements share one hold; both exact proofs required", async () => {
	const { end, hold, refresh } = setup();
	refresh.attest(proof("caller"));
	refresh.observe("lead", "lead-1");
	refresh.check("caller", member("caller", 1));
	refresh.check("lead", member("lead", 1));
	refresh.match();
	await Promise.resolve();
	expect(hold.mock.calls).toEqual([[true]]);
	refresh.attest(proof("lead"));
	await vi.waitFor(() => expect(refresh.waiting()).toBe(false));
	expect(hold.mock.calls).toEqual([[true], [false]]);
	expect(end.signal.aborted).toBe(false);
	refresh.attest(proof("caller"));
	expect(end.signal.aborted).toBe(true);
});

test.each(["expired lead", "mutated expiry"])("pending hold ACK must recheck %s", async reason => {
	const { end, hold, refresh, initial } = setup();
	let ack!: () => void;
	hold.mockImplementationOnce(() => new Promise<void>(done => { ack = done; }));
	refresh.attest(proof("caller"));
	const caller = member("caller", 1);
	refresh.check("caller", caller);
	refresh.match();
	if (reason === "expired lead") initial.lead.isExpired = () => true;
	else caller.getAbsoluteExpiry = () => 102;
	ack();
	await Promise.resolve();
	expect(end.signal.aborted).toBe(true);
	expect(hold.mock.calls).toEqual([[true]]);
});

test.each(["recreated", "expiry", "wrong-event", "duplicate", "timeout", "route-loss"])("revoke without resume on %s", async reason => {
	vi.useFakeTimers();
	try {
		const { end, hold, refresh } = setup();
		refresh.observe("caller", "caller-1");
		if (reason === "recreated") refresh.check("caller", member("caller", 1, 11));
		if (reason === "expiry") {
			refresh.check("caller", member("caller", 1));
			refresh.attest({ ...proof("caller"), expiresAt: 102 });
		}
		if (reason === "wrong-event") refresh.attest({ ...proof("caller"), eventId: "unrelated" });
		if (reason === "duplicate") { refresh.attest(proof("caller")); refresh.attest(proof("caller")); }
		if (reason === "route-loss") end.abort();
		if (reason === "timeout") await vi.advanceTimersByTimeAsync(2000);
		expect(end.signal.aborted).toBe(true);
		expect(hold.mock.calls).toEqual([[true]]);
	} finally { vi.useRealTimers(); }
});
