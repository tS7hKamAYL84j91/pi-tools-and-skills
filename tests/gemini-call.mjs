// Offline lab only. The receiver supplies verified metadata and the exact utterance;
// the scripted model supplies neither routing, approval nor an executable command.
export function createCallHost({ pi, caller, room, origin, speak, privateChat, stopAudio }) {
	const tasks = new Map();
	const usedCalls = new Set();
	let active, work, consulting = false;

	function flush(task) {
		if (task.done && task.ended && !task.received && !task.sending) {
			task.sending = true;
			try { privateChat(room, caller, task.done, `${task.id}:${task.done.sequence}`); }
			finally { task.sending = false; }
		}
	}

	function publish(task, status, final = false) {
		const event = Object.freeze({ id: task.id, sequence: ++task.sequence, status });
		if (final) {
			task.done = event;
			work = undefined;
		}
		if (!task.ended) task.queue.push(event);
		flush(task);
	}

	function interrupt() {
		stopAudio();
		for (const task of tasks.values()) task.playing = undefined;
	}

	function hangup() {
		if (!active) return;
		const { call } = active;
		active = undefined;
		interrupt();
		for (const task of tasks.values()) if (task.call === call) {
			task.ended = true;
			task.queue.length = 0;
			flush(task);
		}
	}

	function valid(meta) {
		return meta.verified === true && meta.room === room && meta.caller === caller && meta.origin === origin &&
			typeId(meta.track) && typeId(meta.call) && meta.tracks === 1;
	}

	function connect(meta, resume = false) {
		if (!valid(meta)) return false;
		if (resume) {
			if (!active || meta.call !== active.call || meta.track !== active.track) return false;
			interrupt();
		} else {
			if (active || usedCalls.has(meta.call)) return false;
			usedCalls.add(meta.call);
		}
		const connection = { call: meta.call, track: meta.track, frame: active?.frame ?? 0 };
		active = connection;
		return {
			get connected() { return active === connection; },
			async audio(source, number, hear) {
				if (active !== connection || !Number.isSafeInteger(number) || number <= connection.frame) return false;
				if (!valid(source) || source.call !== connection.call || source.track !== connection.track) {
					hangup();
					return false;
				}
				connection.frame = number;
				const { request, model } = hear();
				if (model.kind === 'talk') return speak({ status: model.reply });
				if (model.kind === 'consult') {
					if (work || consulting || request !== 'count?') return false;
					consulting = true;
					try {
						const status = await pi.consult(request);
						return active === connection && speak({ status });
					} finally { consulting = false; }
				}
				if (!typeId(model.id)) return false;
				const id = `${connection.call}:${model.id}`;
				const prior = tasks.get(id);
				if (model.kind === 'cancel' && request === 'cancel' && prior && prior === work) {
					prior.abort.abort();
					return true;
				}
				if (model.kind !== 'action' || typeof request !== 'string' || typeof model.interpretation !== 'string') return false;
				if (prior) return prior.request === request && prior.interpretation === model.interpretation;
				if (work || consulting) return false;
				const task = { id, call: connection.call, request, interpretation: model.interpretation,
					queue: [], sequence: 0, abort: new AbortController() };
				tasks.set(id, task);
				work = task;
				publish(task, 'accepted');
				task.finished = pi.act(request, task.interpretation, task.abort.signal, status => publish(task, status), id)
					.then(status => publish(task, status, true), () => publish(task, 'unverified', true));
				return true;
			},
			pause() {
				if (active !== connection) return;
				for (const task of tasks.values()) if (task.call === connection.call) {
					while (task.queue.length) {
						const event = task.queue[0];
						if (event === task.done) {
							if (task.playing) return;
							const attempt = (task.attempt ?? 0) + 1;
							task.attempt = attempt;
							if (speak({ ...event, attempt }) === true) task.playing = attempt;
							return;
						}
						if (speak(event) !== true) return;
						task.queue.shift();
					}
				}
			},
			heard(id, sequence, attempt) {
				const task = tasks.get(id);
				if (active !== connection || task?.call !== connection.call || !task.playing ||
					task.playing !== attempt || task.done.sequence !== sequence) return false;
				task.playing = undefined;
				task.received = true;
				task.queue.shift();
				return true;
			},
			interrupt() { if (active === connection) interrupt(); },
			leave() { if (active === connection) hangup(); },
		};
	}
	return { connect, retryChat() { for (const task of tasks.values()) flush(task); },
		chatAck(id, sequence) {
			const task = tasks.get(id);
			if (!task?.ended || !task.done || task.done.sequence !== sequence) return false;
			task.received = true;
			return true;
		},
		get outstanding() { return [...tasks.values()].some(task => !task.received); },
		async drain() { await Promise.all([...tasks.values()].map(t => t.finished)); } };
}

function typeId(value) { return typeof value === 'string' && /^[a-z0-9-]{1,64}$/.test(value); }
