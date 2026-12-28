// Join validation from voice-pi-bridge 0afaecd7 matrix-rtc/protocol.ts; no command pipe.
export type Join = { generation:string; url:string; token:string; peer:string; lead:string; sfuRoom:string; policy:'trusted-local-sfu' };
const MAX_LINE_BYTES = 8192;
function reject(): never { throw new Error('Rejected participant input'); }
function parse(line:string):Record<string, unknown> {
  if (Buffer.byteLength(line)>MAX_LINE_BYTES) reject();
  let m:unknown;
  try { m=JSON.parse(line); } catch { return reject(); }
  if (!m || typeof m!=='object' || Array.isArray(m)) reject();
  return m as Record<string, unknown>;
}
function field(value:unknown):string {
  if (typeof value!=='string' || !value || /[\s\p{Cc}]/u.test(value)) reject();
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
