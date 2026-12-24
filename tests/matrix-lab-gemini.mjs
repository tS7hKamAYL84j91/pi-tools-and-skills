// Synthetic JSONL peer for Q's isolated transport test. No Matrix or Gemini client.
import { createInterface } from 'node:readline';
import { createCallHost } from './gemini-call.mjs';
import { createFixturePi } from './gemini-disposable-pi.mjs';

const script = new Map([
	['hello', { kind: 'talk', reply: 'hi' }],
	['count?', { kind: 'consult' }],
	['increment once', { kind: 'action', interpretation: 'increment' }],
	['cancel', { kind: 'cancel' }],
]);

const pi = await createFixturePi();
const events = [];
let source, connection, decision;
const host = createCallHost({ caller: 'alice', room: 'private', origin: 'pi',
	pi: {
		consult: question => pi.consult(question),
		act(request, interpretation, signal, update, id) {
			decision = { id, ...Promise.withResolvers() };
			return pi.act(request, interpretation, signal, status => {
				update(status);
				if (status === 'needs-decision') decision.resolve(true);
			}).finally(() => {
				decision.resolve(false);
				decision = undefined;
			});
		},
	},
	speak(event) { events.push({ channel: 'speech', ...event }); return true; },
	privateChat(room, caller, event, transaction) {
		if (room !== 'private' || caller !== 'alice') throw Error('route');
		events.push({ channel: 'chat', ...event, transaction });
	},
	stopAudio() {}, // The external receiver owns actual playback.
});

async function handle(input) {
	switch (input.op) {
		case 'join': case 'resume': {
			const next = host.connect(input, input.op === 'resume');
			if (!next) return false;
			source = input;
			connection = next;
			return true;
		}
		case 'turn': {
			if (!connection) return false;
			const ok = await connection.audio(input.source ?? source, input.frame, () => ({
				request: input.text, model: { ...script.get(input.text), id: input.id ?? 'a' },
			}));
			if (!connection.connected) connection = undefined;
			if (ok && input.text === 'cancel') await host.drain();
			return ok;
		}
		case 'pause':
			if (!connection) return false;
			if (decision) await decision.promise;
			connection.pause();
			return true;
		case 'interrupt': case 'leave':
			if (!connection) return input.op === 'leave';
			connection[input.op]();
			if (input.op === 'leave') connection = undefined;
			return true;
		case 'approve': case 'deny': // Trusted fixture control, never a model turn.
			if (!decision || input.id !== decision.id || !await decision.promise) return false;
			pi.decide(input.op === 'approve');
			await host.drain();
			return true;
		case 'heard': return connection?.heard(input.id, input.sequence, input.attempt) ?? false;
		case 'chat-ack': return host.chatAck(input.id, input.sequence);
		case 'retry-chat': host.retryChat(); return true;
		case 'exit':
			if (connection || decision || host.outstanding) return false;
			await host.drain();
			return true;
		default: return false;
	}
}

try {
	process.exitCode = 1; // EOF without an explicit drained exit is not a successful run.
	for await (const line of createInterface({ input: process.stdin })) {
		const input = JSON.parse(line);
		const ok = await handle(input);
		console.log(JSON.stringify({ ok, events: events.splice(0), executions: pi.executions }));
		if (input.op === 'exit' && ok) { process.exitCode = 0; break; }
	}
} catch {
	process.exitCode = 1;
} finally {
	connection?.leave();
	pi.close();
}
