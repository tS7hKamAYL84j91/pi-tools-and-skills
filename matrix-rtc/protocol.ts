// Private owner pipe. No network or room discovery: the owner pins the endpoint and grant.
export type Join = { generation:string; url:string; token:string; peer:string; lead:string; sfuRoom:string; policy:'trusted-local-sfu' };
export const MAX_LINE_BYTES = 8192;
function reject(): never { throw new Error('Rejected participant input'); }
function parse(line:string):Record<string, unknown> {
  if (Buffer.byteLength(line)>MAX_LINE_BYTES) reject();
  let m:unknown;
  try { m=JSON.parse(line); } catch { return reject(); }
  if (!m || typeof m!=='object' || Array.isArray(m)) reject();
  return m as Record<string, unknown>;
}
function field(value:unknown):string {
  if (typeof value!=='string' || !value || /[\s\x00-\x1f\x7f]/.test(value)) reject();
  return value;
}
export function joinFrame(line:string):Join {
  const m=parse(line);
  const {policy}=m;
  if (Object.keys(m).length!==7 || policy!=='trusted-local-sfu') reject();
  const url=field(m.url), generation=field(m.generation), token=field(m.token);
  const peer=field(m.peer), lead=field(m.lead), sfuRoom=field(m.sfuRoom);
  if (peer===lead || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(generation)) reject();
  if (!/^wss:\/\/(?:[a-z0-9.-]+|\[[0-9a-f:.]+\])(?::[0-9]{1,5})?\/?$/i.test(url) || !url.startsWith('wss://')) reject();
  try { const endpoint=new URL(url); if (!endpoint.hostname || endpoint.port==='0') reject(); } catch { return reject(); }
  return {generation,url,token,peer,lead,sfuRoom,policy};
}
export function commands(generation:string) {
  let listened=false, cued=false, held=false, failed=false, seq=0, last=0, retired=0;
  return (line:string)=>{
    if (failed) reject();
    const m=parse(line);
    if (m.generation!==generation) reject();
    if (m.kind==='failure') {
      if (listened || Object.keys(m).length!==4 || m.turn!==1 || m.seq!==1) reject();
      failed=true;
      return {kind:'failure',turn:1,seq:1} as const;
    }
    if (m.kind==='listen' || m.kind==='cue') {
      if (Object.keys(m).length!==2) reject();
      if (m.kind==='listen' && !listened) { listened=true; return {kind:'listen'} as const; }
      if (m.kind==='cue' && listened && !cued) { cued=true; return {kind:'cue'} as const; }
      return reject();
    }
    if (m.kind==='hold' || m.kind==='resume') {
      if (!cued || Object.keys(m).length!==4 || m.seq!==seq+1 || !Number.isSafeInteger(m.seq) ||
          typeof m.turn!=='number' || !Number.isSafeInteger(m.turn) ||
          m.turn!==(last===0?1:last) || (m.kind==='hold' ? held : !held)) reject();
      held = m.kind==='hold';
      seq++;
      return {kind:m.kind, seq, turn:m.turn};
    }
    const {kind,turn}=m;
    if (!cued || held || Object.keys(m).length!==5 || (kind!=='audio' && kind!=='clear' && kind!=='drain') ||
        m.seq!==seq+1 || !Number.isSafeInteger(m.seq) || typeof turn!=='number' ||
        !Number.isSafeInteger(turn) || turn<last || turn<1 || (turn<=retired && kind!=='clear')) reject();
    if (typeof m.pcm!=='string' || m.pcm.length!==(kind==='audio'?2560:0)) reject();
    const pcm=Buffer.from(m.pcm,'base64');
    if (pcm.toString('base64')!==m.pcm || (kind==='audio' && pcm.length!==1920)) reject();
    seq++;last=turn;
    if (kind!=='audio') retired=turn;
    return {kind,turn,seq,pcm};
  };
}
