import { createHash } from 'node:crypto';
import { isDeepStrictEqual as same } from 'node:util';

export type Role = 'caller' | 'lead';
export type Principal = { mxid: string; device: string };
export type Json = Record<string, unknown>;
export type Pins = {
  caller: Principal; lead: Principal; serverName: string; roomId: string; homeserver: string; sfuUrl: string;
  renewable?: boolean; readyAllowance?: boolean;
};
export const memberType = 'org.matrix.msc3401.call.member';
export const ringType = 'org.matrix.msc4075.rtc.notification';
export const slot = 'm.call#ROOM';
export const memberId = (p: Principal) => `${p.mxid}:${p.device}`;
export const peer = (p: Principal) => createHash('sha256').update(JSON.stringify([p.mxid, memberId(p)])).digest('base64').replace(/=+$/, '');
export const key = (p: Principal) => `_${p.mxid}_${p.device}_m.call`;
export const check: (condition: unknown) => asserts condition = value => { if (!value) throw Error('Voice admission denied'); };
export function object(value: unknown): Json {
  check(value && typeof value === 'object' && !Array.isArray(value));
  return value as Json;
}
export function eventId(id: unknown): string {
  check(typeof id === 'string' && /^\$[^\s/]{1,254}$/.test(id));
  return id;
}
export type Write = { id: string; content: Json; created: number; expires: number };
const enc = encodeURIComponent;

/** The bearer is scoped to this request. The observer must use independent voice-device custody. */
export function matrixAuthority(pins: Pins, observer: () => Promise<string>) {
  const { roomId, caller, lead, homeserver, sfuUrl } = pins;
  const base = new URL(homeserver), media = new URL(sfuUrl);
  check(base.protocol === 'https:' && base.origin === homeserver && media.protocol === 'wss:' &&
    media.hostname === base.hostname && media.port === '8443' && media.origin === sfuUrl && /^![^\s/]+$/.test(roomId));
  check(caller.mxid !== lead.mxid && !!pins.serverName && [caller, lead].every(p => /^@[^\s/:]+:[^\s/]+$/.test(p.mxid) &&
    p.mxid.slice(p.mxid.indexOf(':') + 1) === pins.serverName && /^[a-zA-Z0-9._-]{1,128}$/.test(p.device)));
  const room = `/rooms/${enc(roomId)}`;
  const path = (role: Role) => `${room}/state/${memberType}/${enc(key(pins[role]))}`;
  async function api(token: string, route: string, body?: Json): Promise<unknown> {
    check(typeof token === 'string' && /^[!-~]{1,4096}$/.test(token));
    const response = await fetch(`${homeserver}/_matrix/client/v3${route}`, {
      method: body ? 'PUT' : 'GET', redirect: 'error', signal: AbortSignal.timeout(3000),
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    });
    check(response.status === 200 && response.body);
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of response.body) {
      size += chunk.length; check(size <= 2_097_152); chunks.push(Buffer.from(chunk));
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  }
  async function identify(token: string, role: Role) {
    const actor = object(await api(token, '/account/whoami'));
    check(actor.user_id === pins[role].mxid && actor.device_id === pins[role].device && actor.is_guest !== true);
    const joined = object(object(await api(token, `${room}/joined_members`)).joined);
    check(same(Object.keys(joined).sort(), [caller.mxid, lead.mxid].sort()));
    check(object(await api(token, `${room}/state/m.room.join_rules`)).join_rule === 'invite');
  }
  async function state() {
    const token = await observer();
    await identify(token, 'lead');
    const events = await api(token, `${room}/state`);
    check(Array.isArray(events));
    const roster: string[] = [], members = new Map<string, Json>();
    let invite = false;
    for (const raw of events) {
      const e = object(raw), c = object(e.content);
      if (e.type === 'm.room.member' && (c.membership === 'join' || c.membership === 'invite')) {
        check(c.membership === 'join' && typeof e.state_key === 'string'); roster.push(e.state_key);
      }
      if (e.type === 'm.room.join_rules' && e.state_key === '') invite = c.join_rule === 'invite';
      if (e.type === 'm.room.history_visibility') check(c.history_visibility !== 'world_readable');
      check(e.type !== 'm.room.encryption');
      if (e.type === memberType && Object.keys(c).length) {
        check(e.state_key === key(caller) || e.state_key === key(lead));
        check(!members.has(e.state_key)); members.set(e.state_key, e);
      }
    }
    check(invite && same(roster.sort(), [caller.mxid, lead.mxid].sort()));
    return members;
  }
  function verify(e: Json | undefined, role: Role, type: string, write: Write) {
    check(e && e.room_id === roomId && e.sender === pins[role].mxid && e.type === type && e.event_id === write.id &&
      same(e.content, write.content) && Number.isSafeInteger(e.origin_server_ts) && !object(e.unsigned ?? {}).redacted_because);
    if (type === memberType) check(e.state_key === key(pins[role]));
  }
  async function canonical(role: Role, type: string, write: Write) {
    const token = await observer();
    await identify(token, 'lead');
    const e = object(await api(token, `${room}/event/${enc(write.id)}`));
    verify(e, role, type, write);
    return e.origin_server_ts as number;
  }
  async function put(role: Role, token: string, content: Json, previous?: Write, txn?: string): Promise<Write> {
    const actor = pins[role], clear = !Object.keys(content).length;
    if (txn) {
      check(role === 'caller' && previous && /^[\w.-]{1,128}$/.test(txn) && txn !== '.' && txn !== '..');
      check(typeof content.sender_ts === 'number' && Number.isSafeInteger(content.sender_ts) && Math.abs(Date.now() - content.sender_ts) < 30000);
      check(same(content, { notification_type: 'ring', slot_id: slot, sender_ts: content.sender_ts, lifetime: 30000,
        'm.mentions': { user_ids: [lead.mxid] }, 'm.relates_to': { rel_type: 'm.reference', event_id: previous.id } }));
    } else if (!clear) {
      const duration = role === 'caller' ? 300000 : 350000;
      const expires = previous ? previous.expires - previous.created + duration : duration;
      check(same(content, { application: 'm.call', call_id: '', scope: 'm.room', device_id: actor.device, membershipID: memberId(actor),
        expires, ...(previous ? { created_ts: previous.created } : {}), focus_active: { type: 'livekit', focus_selection: 'multi_sfu' },
        foci_preferred: [{ type: 'm.livekit', url: sfuUrl }] }));
    } else check(previous);
    await identify(token, role);
    const before = await state();
    if (previous) verify(before.get(key(actor)), role, memberType, previous);
    else check(!before.has(key(actor)));
    const route = txn ? `${room}/send/${ringType}/${enc(txn)}` : path(role);
    const id = eventId(object(await api(token, route, content)).event_id);
    check(id !== previous?.id);
    const write = { id, content, created: 0, expires: 0 };
    const ts = await canonical(role, txn ? ringType : memberType, write);
    check(ts <= Date.now() && ts >= Date.now() - 30000);
    const after = await state();
    if (txn) verify(after.get(key(actor)), role, memberType, previous!);
    else {
      const token = await observer();
      await identify(token, 'lead');
      verify(object(await api(token, path(role) + '?format=event')), role, memberType, write);
      if (clear) check(!after.has(key(actor)));
      else verify(after.get(key(actor)), role, memberType, write);
    }
    write.created = !txn && previous ? previous.created : ts;
    write.expires = write.created + (txn ? 30000 : Number(content.expires ?? 0));
    return write;
  }
  return { identify, state, verify, canonical, put };
}
