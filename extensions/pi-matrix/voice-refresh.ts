import type { CallMembership } from "matrix-js-sdk/lib/matrixrtc/index.js";

export type RefreshRole = "caller" | "lead";
export interface RefreshProof {
	role: RefreshRole; previousEventId: string; eventId: string; createdTs: number; expiresAt: number;
}

/** Both roles can refresh together. One hold covers the whole batch, never extending its deadline. */
export function pairRefresh(initial: Record<RefreshRole, CallMembership>, signal: AbortSignal,
	setHeld: (held: boolean) => Promise<void>, invalidate: () => void, synced: () => boolean, deadline: () => number) {
	const pending = new Map<RefreshRole, { eventId: string; proof?: RefreshProof; member?: CallMembership }>();
	let timer: NodeJS.Timeout | undefined, held: Promise<void> | undefined;
	let until = 0, resuming = false;
	signal.addEventListener("abort", () => clearTimeout(timer), { once: true });
	function begin(role: RefreshRole, eventId: string) {
		if (signal.aborted) return;
		const prior = pending.get(role);
		if (!eventId || initial[role].eventId === eventId || (prior && prior.eventId !== eventId) || (!prior && resuming)) {
			invalidate(); return;
		}
		if (prior) return prior;
		pending.set(role, { eventId });
		if (!held) {
			const remaining = Math.min(2000, deadline() - Date.now());
			if (!(remaining > 0)) { invalidate(); return; }
			until = performance.now() + remaining;
			timer = setTimeout(invalidate, remaining).unref();
			held = setHeld(true);
			void held.catch(invalidate);
		}
		return pending.get(role);
	}
	function match() {
		if (!held || resuming || !synced()) return;
		for (const { proof, member } of pending.values()) {
			if (!proof || !member) return;
			if (proof.createdTs !== member.createdTs() || proof.expiresAt !== member.getAbsoluteExpiry()) return invalidate();
		}
		resuming = true;
		const valid = () => synced() && performance.now() < until && (["caller", "lead"] as const).every(role => {
			const p = pending.get(role);
			if (!p) return !initial[role].isExpired();
			return p.member && p.proof && !p.member.isExpired() && p.member.eventId === p.proof.eventId &&
				p.member.createdTs() === p.proof.createdTs && p.member.getAbsoluteExpiry() === p.proof.expiresAt;
		});
		void held.then(async () => {
			if (signal.aborted) return;
			if (!valid()) return invalidate();
			await setHeld(false);
			if (signal.aborted) return;
			if (!valid()) return invalidate();
			for (const [role, p] of pending) initial[role] = p.member!;
			pending.clear();
			held = undefined;
			resuming = false;
			clearTimeout(timer);
		}).catch(invalidate);
	}
	return {
		waiting: () => !!held,
		observe(role: RefreshRole, eventId: string) { begin(role, eventId); },
		attest(proof: RefreshProof) {
			if (proof.previousEventId !== initial[proof.role].eventId) return invalidate();
			const p = begin(proof.role, proof.eventId);
			if (!p || p.proof) return invalidate();
			p.proof = proof;
			match();
		},
		check(role: RefreshRole, member: CallMembership) {
			const old = initial[role];
			if (member.userId !== old.userId || member.memberId !== old.memberId || member.deviceId !== old.deviceId ||
				member.slotId !== old.slotId || member.isExpired() || !member.eventId || member.createdTs() !== old.createdTs()) return invalidate();
			if (member.eventId !== old.eventId) {
				const p = begin(role, member.eventId);
				if (!p || (member.getAbsoluteExpiry() ?? 0) <= (old.getAbsoluteExpiry() ?? 0) ||
					(p.proof && p.proof.expiresAt !== member.getAbsoluteExpiry())) return invalidate();
				p.member = member;
			} else if (pending.get(role)?.member) return invalidate();
		},
		match,
		includes(id: string | undefined) { return !!id && (id === initial.caller.eventId || id === initial.lead.eventId || [...pending.values()].some(p => p.eventId === id)); },
	};
}
