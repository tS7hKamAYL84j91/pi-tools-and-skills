// Synthetic lab only. Stage beside pinned Koffi, libvosk.so and the model directory.
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
const ffi = createRequire(import.meta.url)('koffi');
const challenges = ['six plus six', 'six plus seven'];
const answers = ['twelve', 'thirteen'];
const small = 'zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen'.split(' ');
const tens = 'twenty thirty forty fifty sixty seventy eighty ninety'.split(' ');
function numberWords(n: number) {
  if (n === 100) return 'one hundred';
  if (n < 20) return small[n]!;
  return tens[Math.floor(n/10)-2] + (n%10 ? ' '+small[n%10] : '');
}
const counterQuestions = {consult: 'What is the lab counter?', increment: 'Increment the lab counter once.'};
const [op,id]=process.argv.slice(2);
assert(op && id);
const counter = id !== '1' && id !== '2';

const cb = ffi.proto('int Samples(short *, int, void *)');
function synth(text: string, rate: number): Buffer {
  const lib = ffi.load('libespeak-ng.so.1');
  const hz = lib.func('int espeak_Initialize(int,int,const char *,int)')(2,0,null,0);
  assert(hz > 0);
  const chunks: Buffer[] = [];
  const capture = ffi.register((p: unknown, n: number) => {
    if (p && n > 0) chunks.push(Buffer.from(new Uint8Array(ffi.view(p,n*2))));
    return 0;
  },ffi.pointer(cb));
  try {
    lib.func('void espeak_SetSynthCallback(Samples *)')(capture);
    assert.equal(lib.func('int espeak_SetVoiceByName(const char *)')('en-us'),0);
    assert.equal(lib.func('int espeak_SetParameter(int,int,int)')(1,145,0),0);
    const speak = lib.func('int espeak_Synth(const char *,size_t,unsigned int,int,unsigned int,unsigned int,void *,void *)');
    assert.equal(speak(text,Buffer.byteLength(text)+1,0,1,0,1,null,null),0);
  } finally {
    lib.func('int espeak_Terminate()')();
    ffi.unregister(capture);
  }
  const raw = Buffer.concat(chunks);
  assert(raw.length > hz/2);
  const out = Buffer.alloc(2*Math.ceil(raw.length/2*rate/hz));
  for (let i=0;i<out.length/2;i++) {
    const pos=i*hz/rate, j=Math.floor(pos), a=raw.readInt16LE(j*2), b=raw.readInt16LE(Math.min(j*2+2,raw.length-2));
    out.writeInt16LE(Math.round(a+(b-a)*(pos-j)),2*i);
  }
  return out;
}
function decode(pcm: Buffer): string {
  assert(pcm.length>=6400 && pcm.length<=320000 && pcm.length%2===0);
  const lib=ffi.load(`${import.meta.dirname}/libvosk.so`);
  lib.func('void vosk_set_log_level(int)')(-1);
  const model=lib.func('void *vosk_model_new(const char *)')(`${import.meta.dirname}/model`);
  assert(model);
  // Both challenges, all candidate answers and unknown speech share one grammar.
  const grammar = JSON.stringify(!counter ? ['what is six plus seven reply with just the number',small.join(' ')+' twenty','[unk]']
    : ['what is the lab counter','increment the lab counter once','the current count is','the lab counter is now',...Array.from({length:101},(_,n)=>numberWords(n)),'[unk]']);
  const r=lib.func('void *vosk_recognizer_new_grm(void *,float,const char *)')(model,16000,grammar);
  assert(r);
  try {
    assert(lib.func('int vosk_recognizer_accept_waveform(void *,const char *,int)')(r,pcm,pcm.length)>=0);
    return JSON.parse(lib.func('const char *vosk_recognizer_final_result(void *)')(r)).text.trim();
  } finally {
    lib.func('void vosk_recognizer_free(void *)')(r);
    lib.func('void vosk_model_free(void *)')(model);
  }
}
const i=Number(id)-1;
const questionMode = ['synth','question','selftest'].includes(op);
if (counter) assert(questionMode ? id==='consult'||id==='increment' : /^(?:[1-9][0-9]|100)$/.test(id));
const question = counter ? counterQuestions[id as keyof typeof counterQuestions] : `What is ${challenges[i]}? Reply with just the number.`;
const answer = counter ? numberWords(Number(id)) : answers[i]!;
function recognized(value: string) {
  const words = value.replace(/^(?:the )?(?:current )?(?:lab )?(?:count|counter) is (?:now )?/, '');
  for (let n=0;n<=100;n++) if (words===numberWords(n)) return n;
  return 'unknown';
}
function trim(pcm: Buffer) {
  assert(pcm.length>=6400 && pcm.length<=320000 && pcm.length%2===0);
  let first=pcm.length, last=0;
  for(let start=0;start<pcm.length;start+=640){
    const end=Math.min(start+640,pcm.length);
    let energy=0;
    for(let j=start;j<end;j+=2) energy+=pcm.readInt16LE(j)**2;
    if(energy>=150**2*(end-start)/2){first=Math.min(first,start);last=end;}
  }
  if(!last) return Buffer.alloc(0);
  return pcm.subarray(Math.max(0,first-6400),Math.min(pcm.length,last+6400));
}
function matches(value: string, input: boolean) {
  // Transport control only, never authorisation. Vosk sometimes omits the initial “what”.
  if (input && id==='consult') return /^(what )?is the lab counter$/.test(value);
  if (input) return counter ? value === question.toLowerCase().slice(0,-1) : value.includes(challenges[i]!) && value.includes('number');
  const spoken = counter ? value.replace(/^(?:the )?(?:current )?(?:lab )?(?:count|counter) is (?:now )?/, '') : value;
  return spoken === answer;
}
if(op==='synth') process.stdout.write(synth(question,48000));
else if(op==='fixture') process.stdout.write(synth(answer,16000));
else if(op==='selftest' || op==='test-answer') {
  const isInput = op==='selftest';
  const value=decode(synth(isInput ? question : answer,16000));
  console.log(value);
  assert(matches(value,isInput));
} else {
  assert(op==='question'||op==='verify');
  const raw=readFileSync(0);
  const pcm=op==='verify'?trim(raw):raw;
  const value=pcm.length>=6400?decode(pcm):'';
  const ok=matches(value,op==='question');
  console.log(JSON.stringify({op,id,ok,bytes:raw.length,trimmed:pcm.length,recognized:op==='verify'?recognized(value):undefined}));
  if(!ok) process.exitCode=1;
}
