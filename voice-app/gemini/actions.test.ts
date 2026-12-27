import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { openActions, type Request, type Origin, type Result } from './actions.ts';

const action: Request = { kind:'request_action', turn:1, seq:1, transcript:'Increment once', interpretation:'increment' };
function setup(t: {after(fn:()=>void):void}) {
  const directory = mkdtempSync(join(tmpdir(), 'voice-test-'));
  t.after(()=>rmSync(directory,{recursive:true,force:true}));
  const done = Promise.withResolvers<Result>();
  const interrupted = new AbortController(), hangup = new AbortController();
  const events: string[] = [], deliveries: string[] = [];
  const origin: Origin = {ctx:null,sessionId:'session',callId:'call',requestId:'turn1',current:()=>true,
    hangup:hangup.signal, interrupted:interrupted.signal, progress:text=>events.push(text)};
  let runs=0, id='', effectSignal: AbortSignal | undefined;
  const owner = { directory,sessionId:'session',authorize:async()=>true,authorizeCancel:async()=>true,
    async dispatch(_:Request, __: Origin, work:{id:string;signal:AbortSignal;progress(text:string):void}) {
      runs++; id=work.id; effectSignal=work.signal; work.progress('running'); return done.promise;
    },
    async sendPrivate(txn:string,text:string) { deliveries.push(txn+' '+text); return deliveries.length>1; } };
  return {owner,origin,done,events,deliveries,interrupted,hangup,get runs(){return runs;},get id(){return id;},get signal(){return effectSignal;}};
}

test('a late cancellation approval cannot move to the next action', async t => {
  const f = setup(t), approval = Promise.withResolvers<boolean>(), next = Promise.withResolvers<Result>();
  let task = f.done, cancellations = 0;
  const api = openActions({ ...f.owner, dispatch: async () => task.promise,
    authorizeCancel: async () => { cancellations++; return true; } });
  assert.equal((await api.cancelCurrent(f.origin, async () => true)).status, 'denied');
  await api.handle(action, f.origin);
  const pending = api.cancelCurrent(f.origin, () => approval.promise);
  f.done.resolve({status:'completed',text:'first'});
  await setImmediate();
  task = next;
  assert.equal((await api.handle(action, {...f.origin,requestId:'turn2'})).status,'accepted');
  approval.resolve(true);
  assert.equal((await pending).status, 'denied');
  assert.equal(cancellations, 0);
  next.resolve({status:'completed',text:'second'});
  await setImmediate();
  assert(api.close());
});

test('one action across reconnect and restart; loss of playback and chat ACK never re-executes',async t=>{
  const f=setup(t), api=openActions(f.owner);
  assert.equal((await api.handle(action,f.origin)).status,'accepted');
  assert.equal(api.close(),false);
  const rejoin={...f.origin,callId:'again'};
  assert.equal((await api.handle({...action,seq:2},rejoin)).status,'running');
  assert.equal((await api.handle({...action,transcript:'other'},rejoin)).status,'denied');
  assert.equal((await api.handle(action,{...rejoin,requestId:'new'})).status,'busy');
  f.interrupted.abort(); f.hangup.abort(); assert.equal(f.signal?.aborted,false);
  f.done.resolve({status:'completed',text:'count is 1'}); await setImmediate();
  assert.deepEqual(f.events,['running']); assert.equal(f.deliveries.length,1); assert(api.close());
  const next=openActions(f.owner);
  await next.flush(); await next.flush();
  assert.equal(f.deliveries.length,2); assert.equal(f.deliveries[0],f.deliveries[1]);
  assert.equal((await next.handle(action,{...rejoin,hangup:new AbortController().signal,interrupted:new AbortController().signal})).status,'completed');
  assert.equal(f.runs,1); assert(next.close());
});

test('parallel owners cannot reserve different actions for one Pi session',async t=>{
  const f=setup(t), a=openActions(f.owner), b=openActions(f.owner);
  const results=await Promise.all([a.handle(action,f.origin),b.handle(action,{...f.origin,requestId:'other'})]);
  assert.deepEqual(results.map(r=>r.status).sort(),['accepted','busy']);
  f.done.resolve({status:'completed',text:'only once'}); await setImmediate();
  assert.equal(f.runs,1); assert(a.close()); assert(b.close());
});

test('unconfirmed receipt does not block Pi and replay checks current authority',async t=>{
  const f=setup(t), ack=Promise.withResolvers<boolean>();
  let allowed=true;
  const api=openActions({...f.owner,authorize:async()=>allowed,sendPrivate:async(_,text)=>{
    assert(text.length<=1024 && !/[\r\n]/.test(text)); return ack.promise;
  }});
  await api.handle(action,f.origin);
  f.done.resolve({status:'completed',text:'done\n'+'x'.repeat(1019)}); await setImmediate();
  assert.equal((await api.handle({...action,kind:'consult'},{...f.origin,requestId:'other'})).status,'completed');
  allowed=false; assert.equal((await api.handle(action,f.origin)).status,'denied');
  assert.equal(api.close(),false); ack.resolve(true); await setImmediate(); assert(api.close());
});

test('a stalled private send times out and the next owner retries the same receipt', {timeout:5500}, async t=>{
  const f=setup(t);
  const api=openActions({...f.owner,sendPrivate:async(txn,text)=>{
    f.deliveries.push(txn+' '+text);
    return new Promise<boolean>(()=>{});
  }});
  await api.handle(action,f.origin);
  f.done.resolve({status:'completed',text:'confirmed'});
  await new Promise(resolve=>setTimeout(resolve,3150));
  assert(api.close());
  const next=openActions(f.owner);
  await next.flush(); assert.equal(f.deliveries.length,2); assert.equal(f.deliveries[0],f.deliveries[1]); assert(next.close());
});

test('authorization must hold through dispatch; model and wrong-session claims do not count',async t=>{
  const f=setup(t), api=openActions({...f.owner,authorize:async()=>{f.hangup.abort();return true;}});
  assert.equal((await api.handle(action,{...f.origin,sessionId:'different'})).status,'denied');
  assert.equal((await api.handle({...action,transcript:''}, f.origin)).status,'clarify');
  assert.equal((await api.handle(action,f.origin)).status,'denied'); assert.equal(f.runs,0); assert(api.close());
});

test('only Pi confirms cancellation, not playback interruption or a cancel request',async t=>{
  const f=setup(t), api=openActions(f.owner); await api.handle(action,f.origin);
  assert.equal((await api.cancel('wrong',f.origin)).status,'denied');
  assert.equal((await api.cancel(f.id,f.origin)).status,'running'); assert(f.signal?.aborted);
  assert.deepEqual(f.events,['running']);
  f.done.resolve({status:'cancelled',text:'before increment'}); await setImmediate();
  assert.match(f.deliveries[0]!,/cancelled/); assert(api.close());
});

test('consult is synchronous, no private receipt and no late response to a lost call',async t=>{
  const f=setup(t), api=openActions(f.owner);
  const consult=api.handle({...action,kind:'consult'},f.origin); await setImmediate();
  assert.equal(f.runs,1); f.hangup.abort(); f.done.resolve({status:'completed',text:'hidden'});
  assert.equal((await consult).status,'denied'); assert.equal(f.deliveries.length,0); assert(api.close());
});
