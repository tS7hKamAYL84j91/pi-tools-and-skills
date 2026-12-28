import type { Consultation, VoiceUpdate } from "./live-consult.js";

// The call survives a session switch. An exchange never crosses one.
export function sessionConsult() {
	let active: Consultation | undefined;
	let offerLife = new AbortController();
	let call: { update: VoiceUpdate; signal: AbortSignal } | undefined;
	function offer() {
		if (!call || call.signal.aborted || !active) return;
		const { signal, update } = call;
		const lease = AbortSignal.any([offerLife.signal, signal]);
		active.offer((text, cancel) => lease.aborted ? Promise.resolve(false) :
			update(text, AbortSignal.any([lease, cancel])), lease);
	}
	const binding: Consultation = {
		valid: () => true, // Media admission is independent of the reasoning owner.
		offer(update, signal) {
			call = { update, signal };
			signal.addEventListener("abort", () => { if (call?.signal === signal) call = undefined; }, { once: true });
			offer();
		},
		update: text => active?.update(text),
		open() {
			let origin: Consultation | undefined;
			let exchange: ReturnType<Consultation["open"]> | undefined;
			let started = false;
			return {
				begin() {
					if (!started) {
						started = true;
						origin = active?.valid() ? active : undefined;
						exchange = origin?.open();
					}
					exchange?.begin();
				},
				reset() {
					exchange?.reset();
					started = false;
					origin = exchange = undefined;
				},
				awaiting: () => exchange?.awaiting() ?? false,
				current: () => origin === active && !!exchange?.current(),
				async ask(question, signal) {
					if (!exchange || origin !== active) return { reason: "consult_stale" };
					const original = exchange;
					const answer = await original.ask(question, signal);
					return original === exchange && origin === active ? answer : { reason: "consult_stale" };
				},
			};
		},
	};
	return {
		binding,
		replace(next?: Consultation) {
			offerLife.abort();
			offerLife = new AbortController();
			active = next;
			offer();
		},
	};
}
