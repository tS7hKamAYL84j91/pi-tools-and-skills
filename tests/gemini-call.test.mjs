import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { setImmediate as tick } from 'node:timers/promises';
import { createCallHost } from './gemini-call.mjs';
import { createFixturePi } from './gemini-disposable-pi.mjs';

const source = { verified: true, caller: 'alice', room: 'private', origin: 'pi', call: 'one', track: 'mic', tracks: 1 };
const action = { request: 'increment once', model: { kind: 'action', id: 'a', interpretation: 'increment', approved: true } };
const talk = { request: 'hello', model: { kind: 'talk', reply: 'hi' } };

test('isolated receiver, disposable Pi and private fallback', { timeout: 10000 }, async t => {
	const pi = await createFixturePi();
	t.after(() => pi.close());
	const voice = [], chat = [], calls = [];
	let stops = 0, drop = false;
	const transactions = new Set();
	const host = createCallHost({ ...source, pi: {
		consult(...args) { calls.push(args); return pi.consult(...args); },
		act(...args) { calls.push(args.slice(0, 2)); return pi.act(...args); },
	}, speak(event) { if (drop) return false; voice.push(event); return true; },
	privateChat(room, caller, event, transaction) {
		if (!transactions.has(transaction)) chat.push({ room, caller, event });
		transactions.add(transaction);
	}, stopAudio() { stops++; } });
	for (const bad of [{ verified: false }, { caller: 'mallory' }, { tracks: 2 }, { origin: 'other' }, { room: 'public' }]) {
		assert.equal(host.connect({ ...source, ...bad }), false);
	}
	for (const bad of [{ caller: 'mallory' }, { tracks: 2 }, { origin: 'other' }, { room: 'public' }, { verified: false }]) {
		const probe = { ...source, call: `fault-${Object.keys(bad)[0]}` };
		const live = host.connect(probe);
		assert.equal(await live.audio({ ...probe, ...bad }, 1, assert.fail), false);
		assert.equal(await live.audio(probe, 2, assert.fail), false);
	}
	stops = 0;
	const first = host.connect(source);
	assert.equal(host.connect(source), false);
	assert(await first.audio(source, 1, () => talk));
	assert.equal(calls.length, 0);
	assert.equal(await first.audio(source, 1, assert.fail), false);
	assert(await first.audio(source, 2, () => ({ request: 'count?', model: { kind: 'consult', history: 'omit' } })));
	assert.deepEqual(calls, [['count?']]);
	assert.equal(voice.at(-1).status, 'count: 0');
	assert(await first.audio(source, 3, () => action));
	first.interrupt();
	assert.equal(stops, 1);
	assert(await first.audio(source, 4, () => talk));
	assert.deepEqual(voice.map(e => e.status), ['hi', 'count: 0', 'hi']);
	assert.equal(host.connect({ ...source, track: 'other' }, true), false);
	const resumed = host.connect(source, true);
	first.leave();
	assert.equal(await first.audio(source, 5, assert.fail), false);
	assert.equal(await resumed.audio(source, 4, assert.fail), false);
	assert(await resumed.audio(source, 5, () => action));
	assert.equal(await resumed.audio(source, 6, () => ({ ...action, request: 'different' })), false);
	assert.equal(await resumed.audio(source, 7, () => ({ ...action, model: { ...action.model, interpretation: 'other' } })), false);
	assert.deepEqual(calls, [['count?'], ['increment once', 'increment']]);
	async function waitDecision(call) {
		for (let i = 0; i < 2000; i++) {
			call.pause();
			if (voice.at(-1).status === 'needs-decision') return;
			await tick();
		}
		assert.fail('missing decision');
	}
	await waitDecision(resumed);
	assert.equal(pi.executions, 0);
	assert.deepEqual(voice.slice(3).map(e => [e.id, e.sequence, e.status]), [
		['one:a', 1, 'accepted'], ['one:a', 2, 'running'], ['one:a', 3, 'needs-decision'],
	]);
	resumed.leave();
	const next = { ...source, call: 'two' };
	const second = host.connect(next);
	assert(await second.audio(next, 1, () => talk));
	pi.decide(true);
	await host.drain();
	second.pause();
	assert.equal(voice.at(-1).status, 'hi');
	assert.equal(pi.executions, 1);
	assert(host.outstanding);
	host.retryChat(); // Receiver committed, but the first ACK was lost.
	assert.deepEqual([...transactions], ['one:a:4']);
	assert(!host.chatAck('one:a', 3));
	assert(host.chatAck('one:a', 4));
	host.retryChat();
	assert.deepEqual(chat, [{ room: 'private', caller: 'alice', event: { id: 'one:a', sequence: 4, status: 'count: 1' } }]);
	assert(await second.audio(next, 2, () => action));
	await waitDecision(second);
	assert(await second.audio(next, 3, () => ({ request: 'cancel', model: { kind: 'cancel', id: 'a' } })));
	await host.drain();
	drop = true; second.pause();
	assert.equal(voice.at(-1).status, 'needs-decision');
	drop = false; second.pause(); second.pause();
	assert.equal(voice.filter(e => e.status === 'cancelled').length, 1);
	const heard = () => { const e = voice.at(-1); return second.heard(e.id, e.sequence, e.attempt); };
	assert(heard());
	assert.equal(pi.executions, 1);
	const corrected = { request: 'increment twice', model: { ...action.model, id: 'b' } };
	assert(await second.audio(next, 4, () => corrected));
	await host.drain(); second.pause();
	assert.equal(voice.at(-1).status, 'clarify');
	assert(heard());
	assert(await second.audio(next, 5, () => ({ ...action, model: { ...action.model, id: 'c' } })));
	await waitDecision(second);
	pi.decide(false);
	await host.drain(); second.pause();
	assert.equal(voice.at(-1).status, 'denied');
	second.interrupt();
	assert(!heard()); // Queued is not heard; the late receiver ACK is stale.
	assert.equal(pi.executions, 1);
	assert.equal(await second.audio({ ...next, track: 'other' }, 6, assert.fail), false);
	assert.equal(await second.audio(next, 7, assert.fail), false);
	assert.equal(host.connect(next), false);
	assert.equal(chat.length, 2);
	assert.equal(chat[1].event.status, 'denied');
	assert(host.chatAck('two:c', 4));
	assert(!host.outstanding);
});

test('JSONL lab handoff and normal process exit', () => {
	const turn = (frame, text) => ({ op: 'turn', frame, text, source });
	const commands = [
		{ ...source, op: 'join', tracks: 2 }, { ...source, op: 'join' },
		turn(1, 'hello'), turn(2, 'count?'), turn(3, 'increment once'), turn(4, 'hello'),
		{ op: 'pause' }, { op: 'interrupt' }, { ...source, op: 'resume' }, turn(5, 'increment once'),
		{ op: 'leave' }, { op: 'exit' }, { op: 'approve', id: 'one:a' }, { ...source, op: 'join', call: 'two' },
		{ op: 'turn', frame: 1, text: 'hello' }, { op: 'turn', frame: 2, text: 'increment once' },
		{ op: 'pause' }, { op: 'turn', frame: 3, text: 'cancel' }, { op: 'pause' }, { op: 'approve', id: 'two:a' },
		{ op: 'turn', frame: 4, text: 'increment once', id: 'b' }, { op: 'approve', id: 'two:a' },
		{ op: 'deny', id: 'two:b' }, { op: 'heard', id: 'two:a', sequence: 4, attempt: 1 },
		{ op: 'pause' }, { op: 'heard', id: 'two:b', sequence: 4, attempt: 1 }, turn(5, 'hello'),
		{ op: 'exit' }, { op: 'chat-ack', id: 'one:a', sequence: 4 }, { op: 'exit' },
	];
	const result = spawnSync(process.execPath, [fileURLToPath(new URL('./matrix-lab-gemini.mjs', import.meta.url))], {
		input: commands.map(c => JSON.stringify(c)).join('\n') + '\n', encoding: 'utf8', timeout: 10000,
		env: { PATH: process.env.PATH, PI_OFFLINE: '1', HOME: '/nonexistent' },
	});
	assert.equal(result.status, 0);
	const replies = result.stdout.trim().split('\n').map(line => JSON.parse(line));
	assert.equal(replies.length, commands.length);
	assert.deepEqual(replies.map(r => r.ok), commands.map((_, i) => ![0, 11, 19, 21, 26, 27].includes(i)));
	assert.deepEqual(replies.map(r => r.executions), commands.map((_, i) => Number(i >= 12)));
	assert.deepEqual(replies.flatMap(r => r.events.map(e => `${e.channel}:${e.status}`)), [
		'speech:hi', 'speech:count: 0', 'speech:hi', 'speech:accepted', 'speech:running',
		'speech:needs-decision', 'chat:count: 1', 'speech:hi',
		'speech:accepted', 'speech:running', 'speech:needs-decision', 'speech:cancelled',
		'speech:accepted', 'speech:running', 'speech:needs-decision', 'speech:denied',
	]);
});
