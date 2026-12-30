import { randomUUID } from 'node:crypto';
import { closeSync, constants, lstatSync, openSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual as same } from 'node:util';
import { check, key, matrixAuthority, memberId, memberType, peer, ringType, slot, type Json, type Pins, type Role, type Write } from './issuer-matrix.ts';

export interface MediaAdmin {
  create(room: string): Promise<void>;
  issue(room: string, identity: string, subscribe: boolean): Promise<string>;
  participants(room: string): Promise<{ identity: string; sid: string; active: boolean; mic?: string }[]>;
  promote(room: string, identity: string): Promise<void>;
  destroyAndVerify(room: string): Promise<void>;
}

type Seat = {
  room: string; session: string; lease: string; until: number; verified?: number;
  writes: Partial<Record<Role, Write>>; ring?: Write; binding?: Json;
  pins: Partial<Record<Role, string>>; refresh: number; renew: number;
  emit?: (frame: Json) => boolean; closing?: Promise<void>; timer?: NodeJS.Timeout;
};

/** One dedicated private directory and one voice room per issuer. Never persist bearer tokens or grants. */
export class VoiceIssuer {
  readonly pins: Pins;
  private readonly matrix: ReturnType<typeof matrixAuthority>;
  private readonly media: MediaAdmin;
  private readonly db: DatabaseSync;
  private seat?: Seat;
  private readonly clears: Partial<Record<Role, Write>> = {};
  private recovered = false;
  private stopped = false;

  constructor(directory: string, pins: Pins, observer: () => Promise<string>, media: MediaAdmin) {
    this.pins = Object.freeze({ ...pins, caller: Object.freeze({ ...pins.caller }), lead: Object.freeze({ ...pins.lead }) });
    check(!pins.readyAllowance || pins.renewable === true);
    this.matrix = matrixAuthority(this.pins, observer);
    this.media = media;
    const dir = lstatSync(directory);
    check(dir.isDirectory() && dir.uid === process.getuid!() && (dir.mode & 0o777) === 0o700);
    const file = join(directory, 'voice-seats.sqlite');
    closeSync(openSync(file, constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW, 0o600));
    const st = lstatSync(file);
    check(st.isFile() && st.nlink === 1 && st.uid === dir.uid && !(st.mode & 0o077));
    this.db = new DatabaseSync(file);
    try {
      this.db.exec(`PRAGMA locking_mode=EXCLUSIVE; PRAGMA synchronous=FULL; BEGIN EXCLUSIVE;
        CREATE TABLE IF NOT EXISTS seats(room TEXT PRIMARY KEY, lease TEXT UNIQUE, closed INTEGER NOT NULL DEFAULT 0);
        CREATE UNIQUE INDEX IF NOT EXISTS single_open ON seats(closed) WHERE closed=0;
        CREATE TABLE IF NOT EXISTS consumed(event TEXT PRIMARY KEY); COMMIT;`);
    } catch { this.db.close(); throw Error('Cannot lock private voice ledger'); }
  }

  async recover() {
    check(!this.recovered && !this.stopped);
    for (const row of this.db.prepare('SELECT room FROM seats WHERE closed=0').all()) {
      check(typeof row.room === 'string' && /^[a-f0-9-]{36}$/.test(row.room));
      await this.media.destroyAndVerify(row.room);
      this.db.prepare('UPDATE seats SET closed=1 WHERE room=?').run(row.room);
    }
    this.recovered = true;
  }
  drained() { return !this.seat && this.recovered && !this.db.prepare('SELECT 1 FROM seats WHERE closed=0').get(); }
  private live(s: Seat) { check(!this.stopped && this.seat === s && !s.closing && Date.now() < s.until); }
  private arm(s: Seat, until: number) {
    clearTimeout(s.timer);
    s.until = until;
    s.timer = setTimeout(() => { void this.close(s).catch(() => {}); }, Math.max(0, until - Date.now()));
  }
  private close(s: Seat) {
    return s.closing ??= Promise.resolve().then(async () => {
      clearTimeout(s.timer);
      try { s.emit?.({ type: 'revoke', leaseId: s.lease, sessionId: s.session }); } catch { /* Still evict. */ }
      if (s.verified) await delay(300);
      await this.media.destroyAndVerify(s.room);
      check(this.db.prepare('UPDATE seats SET closed=1 WHERE room=? AND closed=0').run(s.room).changes === 1);
      if (this.seat === s) this.seat = undefined;
    });
  }
  async release(id: string) {
    const s = this.seat;
    if (s && s.lease === id) return this.close(s);
    check(this.db.prepare('SELECT 1 FROM seats WHERE lease=? AND closed=1').get(id));
  }
  async shutdown() {
    this.stopped = true;
    try { if (this.seat) await this.close(this.seat); }
    finally { this.db.close(); }
  }

  async token(auth: string, request: Json) {
    const { caller, roomId, serverName, sfuUrl } = this.pins;
    check(this.drained() && !this.stopped && same(request, { url: sfuUrl, server_name: serverName, room_id: roomId, slot_id: slot, member_id: memberId(caller) }));
    await this.matrix.identify(auth, 'caller');
    check((await this.matrix.state()).size === 0 && !this.stopped && !this.seat);
    const s: Seat = { room: randomUUID(), session: randomUUID(), lease: randomUUID(), until: Date.now()+30000, writes: {}, pins: {}, refresh: 0, renew: 0 };
    this.db.prepare('INSERT INTO seats(room,lease) VALUES (?,?)').run(s.room, s.lease);
    this.seat = s;
    try {
      await this.media.create(s.room);
      this.live(s);
      this.arm(s, s.until);
      const jwt = await this.media.issue(s.room, peer(caller), false);
      this.live(s);
      return { url: sfuUrl, jwt };
    } catch { await this.close(s); throw Error('Cannot reserve voice seat'); }
  }

  async write(auth: string, role: Role, content: Json, txn?: string) {
    const s = this.seat;
    const clear = !txn && !Object.keys(content).length;
    if (clear) {
      const old = this.clears[role];
      check(old && (!s || s.writes[role] === old));
      const result = await this.matrix.put(role, auth, content, old);
      delete this.clears[role];
      if (s) await this.close(s);
      return { event_id: result.id };
    }
    check(s); this.live(s);
    const previous = s.writes[role];
    if (txn) check(role === 'caller' && previous && !s.ring && !s.verified);
    else if (previous) check(this.pins.renewable && s.verified && previous.expires > Date.now());
    else check(role === 'caller' ? !s.verified : !!s.verified);
    const w = await this.matrix.put(role, auth, content, previous, txn);
    this.live(s);
    try {
      this.db.prepare('INSERT INTO consumed(event) VALUES (?)').run(w.id);
      if (txn) {
        check(previous && w.created >= previous.created && w.created < previous.created + 30000);
        s.ring = w;
        s.binding = { roomId: this.pins.roomId, senderMxid: this.pins.caller.mxid, slotId: slot,
          mediaPeer: peer(this.pins.caller), membershipEventId: previous.id, ringEventId: w.id };
      } else {
        s.writes[role] = this.clears[role] = w;
        if (previous) {
          await this.audit(s);
          check(previous.expires > Date.now() && w.created === previous.created && w.expires > previous.expires);
          check(s.emit?.({ type: 'refresh', leaseId: s.lease, sessionId: s.session, sequence: ++s.refresh,
            role, previousEventId: previous.id, eventId: w.id, createdTs: w.created, expiresAt: w.expires }));
        }
      }
      return { event_id: w.id };
    } catch { await this.close(s); throw Error('Invalid voice evidence'); }
  }

  private async audit(s: Seat) {
    this.live(s);
    check(s.ring && s.writes.caller);
    const members = await this.matrix.state();
    await this.matrix.canonical('caller', ringType, s.ring);
    for (const role of ['caller', 'lead'] as const) {
      const write = s.writes[role];
      const current = members.get(key(this.pins[role]));
      if (write) {
        this.matrix.verify(current, role, memberType, write);
        check(write.expires > Date.now());
      } else check(!current);
    }
    const roster = await this.media.participants(s.room);
    check(roster.length >= 1 && roster.length <= (s.verified ? 2 : 1));
    for (const role of ['caller', 'lead'] as const) {
      const participant = roster.find(p => p.identity === peer(this.pins[role]));
      if (role === 'lead' && !s.pins.lead && (!s.verified || Date.now() < s.verified + 12000) && !participant?.mic) {
        check(!participant || !!s.writes.lead); continue;
      }
      check(participant && participant.active && participant.mic && participant.sid && s.writes[role]);
      const pin = JSON.stringify([participant.sid, participant.mic]);
      check(!s.pins[role] || s.pins[role] === pin); s.pins[role] = pin;
    }
    check(roster.every(p => p.identity === peer(this.pins.caller) || p.identity === peer(this.pins.lead)));
    this.live(s);
  }
  async target(binding: Json) {
    const s = this.seat;
    check(s && !s.verified && s.binding && same(binding, s.binding));
    await this.audit(s);
    const { sfuUrl, lead, caller } = this.pins;
    return { type: 'target', sessionId: s.session, sfuUrl, sfuRoom: s.room, mediaPeer: peer(caller), leadMemberId: memberId(lead), leadMediaPeer: peer(lead) };
  }
  async claim(binding: Json, emit: (frame: Json) => boolean) {
    const s = this.seat;
    check(s && !s.verified);
    const target = await this.target(binding);
    check(!s.verified && s.ring && s.writes.caller);
    const expiresAt = Math.min(s.until, s.writes.caller.created + 30000, s.ring.expires, Number(s.ring.content.sender_ts) + 30000);
    s.verified = Date.now();
    try {
      check(s.verified < expiresAt);
      this.db.prepare('INSERT INTO consumed(event) VALUES (?)').run(`lease:${s.lease}`);
      await this.media.promote(s.room, target.mediaPeer);
      await this.audit(s);
      const token = await this.media.issue(s.room, target.leadMediaPeer, true);
      this.live(s); check(Date.now() < expiresAt);
      s.emit = emit;
      this.arm(s, s.verified + 60000);
      check(emit({ type: 'grant', leaseId: s.lease, liveUntil: s.until,
        receipt: { ...s.binding, sessionId: s.session, authenticatedDeviceId: this.pins.caller.device, sfuRoom: s.room, verifiedAt: s.verified, expiresAt },
        join: { url: target.sfuUrl, token, peer: target.mediaPeer, sfuRoom: s.room, policy: 'trusted-local-sfu' } }));
      return s.lease;
    } catch { await this.close(s); throw Error('Voice grant denied'); }
  }
  async watch() {
    const s = this.seat;
    if (!s?.verified || s.closing) return;
    try {
      await this.audit(s);
      const now = Date.now();
      const cap = s.verified + (this.pins.readyAllowance ? 630000 : 600000);
      if (this.pins.renewable && s.until - now <= 30000 && s.until < cap) {
        check(s.pins.lead);
        const liveUntil = Math.min(now + 60000, cap);
        check(s.emit?.({ type: 'renew', leaseId: s.lease, sessionId: s.session, sequence: ++s.renew, liveUntil }));
        this.arm(s, liveUntil);
      }
    } catch { await this.close(s); }
  }
}
