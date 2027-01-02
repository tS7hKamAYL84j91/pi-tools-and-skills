import type { Consultation, VoiceUpdate } from "./live-consult.js";

// The call survives a session switch. An exchange never crosses one.
export function sessionConsult(enableWork = false) {
	let active: Consultation | undefined;
	let invalidate: (() => void) | undefined;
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
		ownerCurrent: () => active?.valid() === true,
		postTranscript: text => active?.postTranscript?.(text),
		onOwnerChange(clear, signal) {
			invalidate = clear;
			signal.addEventListener("abort", () => { if (invalidate === clear) invalidate = undefined; }, { once: true });
		},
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
				async ask(question, signal, matchedSpeech, snapshot) {
					if (!exchange || origin !== active) return { reason: "consult_stale" };
					const original = exchange;
					const answer = await original.ask(question, signal, matchedSpeech, snapshot);
					return original === exchange && origin === active ? answer : { reason: "consult_stale" };
				},
			};
		},
	};
	if (enableWork) binding.work = (generation, admitted) => {
		let owner: Consultation | undefined;
		let work: ReturnType<NonNullable<Consultation["work"]>> | undefined;
		function bound() {
			if (!work && active?.valid() && admitted()) {
				owner = active;
				const source = owner;
				work = source.work?.(generation, () => source === active && admitted());
			}
			return owner === active && admitted() ? work : undefined;
		}
		return {
			mediaCurrent: () => bound()?.mediaCurrent?.() === true,
			mic(samples) { bound()?.mic?.(samples); },
			content(content) { bound()?.content?.(content); },
			pending: () => !!work?.pending(),
			reset() {
				work?.reset();
				owner = work = undefined;
			},
			observeFinal(text, signal) {
				if (active?.valid()) bound()?.observeFinal?.(text, signal);
			},
			async request(text, id, signal) {
				const original = work;
				if (!original || owner !== active || !owner?.valid()) return { reason: "consult_stale" };
				const result = await original.request(text, id, signal);
				return original === work && owner === active && owner.valid() ? result : { reason: "consult_stale" };
			},
		};
	};
	return {
		binding,
		replace(next?: Consultation) {
			if (active !== next) invalidate?.();
			offerLife.abort();
			offerLife = new AbortController();
			active = next;
			offer();
		},
	};
}
