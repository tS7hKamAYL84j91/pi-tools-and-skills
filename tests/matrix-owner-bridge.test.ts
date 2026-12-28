import { mkdtempSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ClientEvent, EventType, MatrixEvent, SyncState } from "matrix-js-sdk";
import type { RefreshProof } from "../extensions/pi-matrix/voice-refresh.ts";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { expect, test, vi } from "vitest";
import { installMatrixVoiceOwner } from "../voice-app/matrix-owner.ts";

const { prepare, target, broker } = vi.hoisted(() => ({ prepare: vi.fn(), target: vi.fn(), broker: vi.fn() }));
vi.mock("../extensions/pi-matrix/voice-owned-sdk.ts", () => ({ prepareOwnedLocalMatrixVoice: prepare }));
vi.mock("../extensions/pi-matrix/voice-lease-client.ts", () => ({ hasPrivateVoiceLeaseSocket: async () => true,
	getUnixTrustedLocalTarget: target, createUnixTrustedLocalBroker: broker }));

// Exercise real owner, ring, stage and child pipes. Only custody, SDK and broker are synthetic.
test.each(["normal", "startup", "coalesced", "reply", "pi", "refresh", "match", "mismatch", "punctuation", "absent"])("automatic bridge drains on stop: %s", async mode => {
	const fixture = "./matrix-ring-fixture.mjs";
	const f = await (await import(fixture)).ringFixture();
	const root = mkdtempSync(join(tmpdir(), "voice-auto-"));
	const marked = (name: string) => existsSync(join(root, name));
	function child(name: string, body: string) {
		const script = join(root, `${name}.ts`);
		writeFileSync(script, `import { createInterface } from 'node:readline';
import { writeFileSync } from 'node:fs';
import assert from 'node:assert/strict';
const mark = (name:string) => writeFileSync(${JSON.stringify(root)}+'/'+name, '');
const lines = createInterface({input:process.stdin})[Symbol.asyncIterator]();
const read = async () => JSON.parse((await lines.next()).value);
const send = (x:object) => console.log(JSON.stringify(x));
${body}`);
		return { node: process.execPath, script };
	}
	const participant = child("participant", `
const {generation, sfuRoom, peer, lead}=await read();
const ids={generation,participantSid:'P',publicationSid:'T'};
send({...ids,kind:'ready',room:sfuRoom,peer,lead,dtlsSrtp:true,cue:true,failureCue:true,hold:true});
if(${mode === "startup" || mode === "coalesced"}) {
 assert.deepEqual(await read(),{kind:'failure',generation,turn:1,seq:1});
 send({kind:'ack',generation,turn:1,seq:1});
 assert((await lines.next()).done);
 mark('closed'); process.exit(0);
}
assert.equal((await read()).kind,'listen');
assert.equal((await read()).kind,'cue');
for(let i=0;i<61;i++) send({...ids,kind:'mic',sequence:i+1,pcm:Buffer.alloc(640,i<18?10:0).toString('base64')});
const tones:number[]=[];
for await (const line of lines) {
 const {kind,turn,seq,pcm}=JSON.parse(line);
 if(kind==='hold' || kind==='resume') mark(kind);
 if(kind==='audio') {
  const bytes=Buffer.from(pcm,'base64');
  assert.equal(bytes.length,1920);
  let crossings=0;
  for(let i=2;i<bytes.length;i+=2) if(bytes.readInt16LE(i-2)<=0 && bytes.readInt16LE(i)>0) crossings++;
  tones.push(crossings);
  mark('audio');
 }
 if(kind==='drain' && turn===2 && ${mode === "pi"}) mark('update');
 if(kind==='drain' && turn===2 && ${mode !== "pi"}) {
  assert.deepEqual(tones,[14,14,14,14,14,14,0,0,7,7,7,7,7,7]);
  mark('failure-cue');
 }
 send({kind:'ack',generation,turn,seq});
 if(kind==='drain') mark('drained');
}
mark('closed');`);
	const finalizing = ["match", "mismatch", "punctuation", "absent"].includes(mode);
	const provider = child("provider", `
assert.deepEqual(process.argv.slice(2),${mode === "pi" || finalizing ? "['--pi']" : "[]"});
if(${mode === "coalesced"}) process.stdout.write('{"type":"ready"}\\n{"type":"invalid"}\\n');
else send({type:'ready'});
for await (const line of lines) {
 const {type,turn}=JSON.parse(line);
 if(type==='shutdown') break;
 if(type==='end' || type==='update') {
  if(${mode === "pi"} && type==='end') {
   for(const [seq,kind] of [[1,'consult'],[2,'request_action']]) {
    send({type:'request',turn,seq,kind,transcript:'Original caller words',interpretation:'Untrusted model text'});
    assert.deepEqual(await read(),{type:'result',turn,seq,status:'completed',text:'Approved summary'});
   }
  }
  if(${finalizing} && type==='end') {
   send({type:'finalize_action',turn,seq:1,kind:'request_action',transcript:'increment the lab counter once.',interpretation:'Not caller words'});
   const result=await read();
   assert.equal(result.status,${mode === "match" ? "'completed'" : "'unverified'"});
   if(result.status==='unverified') assert.equal(result.text, 'I couldn’t verify the exact wording. Nothing was started. Please send the request in Matrix.');
   assert.equal(result.turn,turn);
  }
  if(${mode === "reply"}) { send({type:'error',turn}); continue; }
  send({type:'audio',turn,pcm:Buffer.alloc(960,12).toString('base64')});
  send({type:'complete',turn});
 }
}`);
	const { roomId, operatorMxid, botMxid } = f.policy;
	const model = { provider: "openai", api: "openai-responses", id: "fixture", baseUrl: "https://example.invalid", requestUrl: "https://example.invalid/responses" };
	const ctx = { mode: "tui", hasUI: true, cwd: root, model, isIdle: () => true, hasPendingMessages: () => false,
		isProjectTrusted: () => true, sessionManager: { getSessionId: () => "fixture", getLeafId: () => null }, ui: { notify: vi.fn() } };
	const starts: Array<() => void> = [];
	const pi = { on(name: string, fn: (e: object, c: typeof ctx) => void) { if (name === "session_start") starts.push(() => fn({}, ctx)); },
		registerCommand() {} } as unknown as ExtensionAPI;
	const readApiKey = vi.fn(() => mode === "startup" ? "" : "offline-only");
	prepare.mockResolvedValue({ close: vi.fn(), bootstrap: { getSession: () => f } });
	target.mockImplementation(async (_, binding) => (await f.broker.issueTrustedLocalGrant(binding)).target);
	const mediaReady = vi.fn(() => true);
	let attest!: (proof: RefreshProof) => void;
	broker.mockReturnValue(mode !== "refresh" ? f.broker : { async issueTrustedLocalGrant(binding: unknown) {
		return { ...await f.broker.issueTrustedLocalGrant(binding), mediaReady, onRefresh(fn: typeof attest) { attest = fn; } };
	} });
	const handle = vi.fn<import("../voice-app/matrix-requests.ts").PiRequests["handle"]>(async (req, origin) => {
		if (mode === "pi" && req.kind === "request_action") origin.progress("Counter updated");
		return { status: "completed", text: "Approved summary" };
	});
	let captured = false;
	const finalizeAction = vi.fn<import("../voice-app/matrix-requests.ts").ActionFinalizer>(async ({ pcm }) => {
		captured = pcm.equals(Buffer.concat([Buffer.alloc(640 * 18, 10), Buffer.alloc(640 * 42)]));
		if (mode === "punctuation") return "Increment the lab counter once";
		return mode === "match" ? "Increment the lab counter once." : "Increment the lab counter twice.";
	});
	const owner = installMatrixVoiceOwner(pi, { workspace: root, sessionId: "fixture", model, autoListen: true,
		piRequests: finalizing ? { handle, finalizeAction: mode === "absent" ? undefined : finalizeAction } : mode === "pi" ? { handle } : undefined,
		renewableLease: mode === "refresh", membershipRefresh: mode === "refresh", readyLeaseAllowance: mode === "refresh",
		authenticatedSpeech: { policy: "matrix-jim-v1", sessionId: "fixture", operatorMxid, roomId },
		roomId, operatorMxid, botMxid, homeserver: "https://example.invalid", voiceDeviceId: "VOICE",
		sfuUrl: f.policy.trustedLocalSfu.sfuUrl, leaseSocket: join(root, "fixture"), participant, liveProvider: { ...provider, readApiKey },
		admission: { current: () => true, signal: new AbortController().signal }, readAuthorization: async () => "offline",
		brokerDrained: async () => f.count.leaves === 1 });
	try {
		starts.forEach(fn => fn());
		await vi.waitFor(() => expect(owner.status().armed).toBe(true));
		expect(readApiKey).not.toHaveBeenCalled();
		await f.ring();
		const preListen = mode === "startup" || mode === "coalesced";
		await vi.waitFor(() => expect(marked(preListen ? "closed" : mode === "pi" ? "update" : "drained")).toBe(true), { timeout: 3500 });
		expect(marked("audio")).toBe(!preListen);
		expect(marked("failure-cue")).toBe(mode === "reply");
		if (finalizing) {
			expect(handle).toHaveBeenCalledTimes(mode === "match" ? 1 : 0);
			expect(finalizeAction).toHaveBeenCalledTimes(mode === "absent" ? 0 : 1);
			if (mode !== "absent") {
				const [input] = finalizeAction.mock.calls[0]!;
				expect(captured).toBe(true);
				expect(input.pcm.every(n => n === 0)).toBe(true);
				expect(input).not.toHaveProperty("transcript");
				if (mode === "match") {
					const [request, origin] = handle.mock.calls[0]!;
					expect(input.callId).toBe(origin.callId);
					expect(input.turn).toBe(request.turn);
					expect(request.transcript).toBe("Increment the lab counter once.");
					expect(request.provisional).toBeUndefined();
				}
			}
		} else if (mode === "refresh") {
			expect(mediaReady).toHaveBeenCalledTimes(1);
			expect(broker.mock.calls.at(-1)?.slice(2)).toEqual([true, true, true]);
			const room = f.client.getRoom(roomId);
			const stateKey = `_${operatorMxid}_PHONE_m.call`;
			const old = room.currentState.getStateEvents(EventType.GroupCallMemberPrefix, stateKey);
			const createdTs = old.getTs();
			const expires = 18_000_000; // Fixture defaults to a four-hour membership.
			attest({ role: "caller", previousEventId: old.getId(), eventId: "$replacement", createdTs, expiresAt: createdTs + expires });
			await vi.waitFor(() => expect(marked("hold")).toBe(true));
			expect(marked("resume")).toBe(false);
			room.currentState.setStateEvents([new MatrixEvent({ type: EventType.GroupCallMemberPrefix, room_id: roomId,
				sender: operatorMxid, state_key: stateKey, event_id: "$replacement", origin_server_ts: Date.now(),
				content: { ...old.getContent(), created_ts: createdTs, expires } })]);
			// The offline fixture has no running SDK sync loop to populate the session cache.
			const session = f.client.matrixRTC.getRoomSession(room);
			session.memberships = await session.constructor.sessionMembershipsForSlot(room, { application: "m.call", id: "ROOM" });
			f.client.store.setSyncToken("refresh");
			f.client.emit(ClientEvent.Sync, SyncState.Syncing, SyncState.Syncing, { nextSyncToken: "refresh", catchingUp: false });
			await vi.waitFor(() => expect(marked("resume")).toBe(true));
			expect(f.count.leaves).toBe(0);
		} else if (mode === "pi") {
			expect(handle).toHaveBeenCalledTimes(2);
			const [req, origin] = handle.mock.calls[1]!;
			expect(req.transcript).toBe("Original caller words");
			expect(req.interpretation).toBe("Untrusted model text");
			expect(origin.ctx).toBe(ctx);
			expect(origin.current()).toBe(true);
			expect(origin.requestId).toBe(handle.mock.calls[0]![1].requestId);
		} else if (mode !== "normal") {
			await vi.waitFor(() => expect(owner.status().ready).toBe(true));
			expect(ctx.ui.notify).toHaveBeenCalledTimes(1);
			expect(f.count.leaves).toBe(1);
		}
		expect(readApiKey).toHaveBeenCalledTimes(1);
		expect(await owner.unload()).toBe(true);
		expect(marked("closed")).toBe(true);
		if (mode === "pi") expect(handle.mock.calls[0]![1].hangup.aborted).toBe(true);
		expect(f.count.leaves).toBe(1);
		expect(owner.status().sdkOwned).toBe(false);
	} finally { owner.disarm(); f.close(); rmSync(root, { recursive: true, force: true }); }
}, 8000);
