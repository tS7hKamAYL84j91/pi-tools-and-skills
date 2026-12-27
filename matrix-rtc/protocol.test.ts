import test from 'node:test';
import assert from 'node:assert/strict';
import {joinFrame,commands} from './protocol.ts';
const generation='17d93a0b-2815-4aa5-9160-a9cac3baf3bd';
test('private join requires a UUID, distinct identities, secure owner endpoint and scoped policy',()=>{
 const join={generation,url:'wss://fixture.invalid:8443',token:'dummy',peer:'caller',lead:'lead',sfuRoom:'room',policy:'trusted-local-sfu'};
 assert.deepEqual(joinFrame(JSON.stringify(join)),join);
 for (const bad of [{peer:'lead'},{token:''},{generation:'fixture'},{url:'ws://fixture.invalid'},
   {url:'wss://fixture.invalid/?query'},{url:'wss://user@fixture.invalid'},{url:'wss://%66ixture.invalid'},
   {url:'wss://fixture.invalid/path'},{policy:'other'},{other:true}]) assert.throws(()=>joinFrame(JSON.stringify({...join,...bad})));
});
test('reject wrong generation, pre-listen audio, bad PCM, replays and retired turns',()=>{
 const next=commands(generation); const send=(m:object)=>next(JSON.stringify({generation,...m}));
 const audio={kind:'audio',turn:1,seq:1,pcm:Buffer.alloc(1920).toString('base64')};
 assert.throws(()=>send(audio)); assert.throws(()=>send({kind:'listen',generation:'old'}));
 assert.throws(()=>send({kind:'cue'})); send({kind:'listen'}); assert.throws(()=>send(audio));
 send({kind:'cue'}); assert.throws(()=>send({kind:'listen'})); assert.throws(()=>send({kind:'cue'}));
 assert.throws(()=>send({...audio,pcm:'AA=='}));send(audio); assert.throws(()=>send(audio));
 send({kind:'clear',turn:1,seq:2,pcm:''}); assert.throws(()=>send({...audio,seq:3}));
 send({...audio,turn:2,seq:3});send({kind:'drain',turn:2,seq:4,pcm:''});
});
test('accept hold/resume after cue with next seq and last media turn, preserving retired',()=>{
 const next=commands(generation); const send=(m:object)=>next(JSON.stringify({generation,...m}));
 const pcm=Buffer.alloc(1920).toString('base64');
 assert.throws(()=>send({kind:'hold',seq:1,turn:1}));
 send({kind:'listen'}); assert.throws(()=>send({kind:'hold',seq:1,turn:1}));
 send({kind:'cue'});
 assert.throws(()=>send({kind:'hold',seq:1,turn:2}));
 assert.throws(()=>send({kind:'hold',seq:2,turn:1}));
 assert.throws(()=>send({kind:'hold',seq:1,turn:1,extra:true}));
 assert.deepEqual(send({kind:'hold',seq:1,turn:1}),{kind:'hold',seq:1,turn:1});
 assert.throws(()=>send({kind:'hold',seq:2,turn:1}));
 assert.throws(()=>send({kind:'audio',seq:2,turn:1,pcm}));
 assert.throws(()=>send({kind:'resume',seq:2,turn:1,extra:true}));
 assert.deepEqual(send({kind:'resume',seq:2,turn:1}),{kind:'resume',seq:2,turn:1});
 assert.throws(()=>send({kind:'resume',seq:3,turn:1}));
 assert.throws(()=>send({kind:'audio',seq:4,turn:1,pcm}));
 send({kind:'audio',seq:3,turn:1,pcm});
 send({kind:'clear',seq:4,turn:1,pcm:''});
 send({kind:'audio',seq:5,turn:2,pcm});
 assert.deepEqual(send({kind:'hold',seq:6,turn:2}),{kind:'hold',seq:6,turn:2});
});
test('failure is exact, pre-listen, and terminal',()=>{
 const next=commands(generation); const send=(m:object)=>next(JSON.stringify({generation,...m}));
 const failure={kind:'failure',turn:1,seq:1};
 for (const bad of [{generation:'old'},{turn:2},{seq:2},{seq:'1'},{pcm:''},{extra:true}]) {
   assert.throws(()=>send({...failure,...bad}));
 }
 assert.deepEqual(send(failure),failure);
 for (const m of [failure,{kind:'listen'},{kind:'cue'},{kind:'drain',turn:1,seq:2,pcm:''}]) {
   assert.throws(()=>send(m));
 }
 const normal=commands(generation);
 assert.deepEqual(normal(JSON.stringify({generation,kind:'listen'})),{kind:'listen'});
 assert.throws(()=>normal(JSON.stringify({generation,...failure})));
 assert.deepEqual(normal(JSON.stringify({generation,kind:'cue'})),{kind:'cue'});
 assert.throws(()=>normal(JSON.stringify({generation,...failure})));
});
