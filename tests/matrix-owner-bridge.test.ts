import { mkdtempSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { expect, test, vi } from "vitest";
import { installMatrixVoiceOwner } from "../voice-app/matrix-owner.ts";

const { prepare, target, broker } = vi.hoisted(() => ({ prepare: vi.fn(), target: vi.fn(), broker: vi.fn() }));
vi.mock("../extensions/pi-matrix/voice-owned-sdk.ts", () => ({ prepareOwnedLocalMatrixVoice: prepare }));
vi.mock("../extensions/pi-matrix/voice-lease-client.ts", () => ({ hasPrivateVoiceLeaseSocket: async () => true,
	getUnixTrustedLocalTarget: target, createUnixTrustedLocalBroker: broker }));

// Exercise real owner, ring, stage and child pipes. Only custody, SDK and broker are synthetic.
test.each(["normal", "startup", "reply"])("automatic bridge drains on stop: %s", async mode => {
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
send({...ids,kind:'ready',room:sfuRoom,peer,lead,dtlsSrtp:true,cue:true,failureCue:true});
if(${mode === "startup"}) {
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
 if(kind==='audio') {
  const bytes=Buffer.from(pcm,'base64');
  assert.equal(bytes.length,1920);
  let crossings=0;
  for(let i=2;i<bytes.length;i+=2) if(bytes.readInt16LE(i-2)<=0 && bytes.readInt16LE(i)>0) crossings++;
  tones.push(crossings);
  mark('audio');
 }
 if(kind==='drain' && turn===2) {
  assert.deepEqual(tones,[14,14,14,14,14,14,0,0,7,7,7,7,7,7]);
  mark('failure-cue');
 }
 send({kind:'ack',generation,turn,seq});
 if(kind==='drain') mark('drained');
}
mark('closed');`);
	const provider = child("provider", `
send({type:'ready'});
for await (const line of lines) {
 const {type,turn}=JSON.parse(line);
 if(type==='shutdown') break;
 if(type==='end') {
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
	broker.mockReturnValue(f.broker);
	const owner = installMatrixVoiceOwner(pi, { workspace: root, sessionId: "fixture", model, autoListen: true,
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
		await vi.waitFor(() => expect(marked(mode === "startup" ? "closed" : "drained")).toBe(true), { timeout: 3500 });
		expect(marked("audio")).toBe(mode !== "startup");
		expect(marked("failure-cue")).toBe(mode === "reply");
		if (mode !== "normal") {
			await vi.waitFor(() => expect(owner.status().ready).toBe(true));
			expect(ctx.ui.notify).toHaveBeenCalledTimes(1);
			expect(f.count.leaves).toBe(1);
		}
		expect(readApiKey).toHaveBeenCalledTimes(1);
		expect(await owner.unload()).toBe(true);
		expect(marked("closed")).toBe(true);
		expect(f.count.leaves).toBe(1);
		expect(owner.status().sdkOwned).toBe(false);
	} finally { owner.disarm(); f.close(); rmSync(root, { recursive: true, force: true }); }
}, 8000);
