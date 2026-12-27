// One private owner directory per bound Matrix account, room and Pi session.
import { createHash } from 'node:crypto';
import { lstatSync, closeSync, openSync, constants } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export type Request = { provisional?: true; turn: number; seq: number; kind: 'consult' | 'request_action'; transcript: string; interpretation: string };
export type Origin = { ctx: unknown; sessionId: string; callId: string; requestId: string; current(): boolean;
  hangup: AbortSignal; interrupted: AbortSignal; progress(text: string): void };
export type Result = { status: string; text: string };
type Work = { id: string; signal: AbortSignal; progress(text: string): void };
type Owner<T extends Origin> = {
  directory: string; sessionId: string;
  authorize(request: Readonly<Request>, origin: T): Promise<boolean>;
  dispatch(request: Readonly<Request>, origin: T, work: Work): Promise<Result>;
  authorizeCancel?(id: string, origin: T): Promise<boolean>;
  reconcile?(id: string): Promise<Result | undefined>;
  sendPrivate(txnId: string, text: string): Promise<boolean>;
};
const hash = (...values: string[]) => createHash('sha256').update(JSON.stringify(values)).digest('hex');
const busy = { status: 'busy', text: 'Pi is busy. No new action was started.' };
const denied = { status: 'denied', text: 'This request was not authorised.' };
const clarify = { status: 'clarify', text: 'Please clarify the request.' };
const unknown = { status: 'unknown', text: 'Outcome unconfirmed. Check Pi before repeating the request.' };
const final = new Set(['completed', 'failed', 'cancelled', 'denied', 'unknown', 'clarify', 'busy']);
const bounded = (s: unknown, max: number): s is string => typeof s === 'string' && !!s.trim() && s.length <= max;

// A missing reply leaves the record pending, not the Pi owner blocked.
async function attempt<T>(run: () => Promise<T>): Promise<T | undefined> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([run(), new Promise<undefined>(resolve => {
      timer = setTimeout(() => resolve(undefined), 3000);
    })]);
  } catch { return undefined; }
  finally { clearTimeout(timer); }
}

export function openActions<T extends Origin>(owner: Owner<T>) {
  const { directory, sessionId } = owner;
  const dir = lstatSync(directory);
  if (!bounded(sessionId, 512) || !dir.isDirectory() || dir.uid !== process.getuid!() || (dir.mode & 0o077)) throw Error('Private action directory required');
  const file = join(directory, 'actions.sqlite');
  closeSync(openSync(file, constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW, 0o600));
  const info = lstatSync(file);
  if (!info.isFile() || info.nlink !== 1 || info.uid !== dir.uid || (info.mode & 0o077)) throw Error('Unsafe action store');
  const db = new DatabaseSync(file);
  db.exec(`CREATE TABLE IF NOT EXISTS actions (
    id TEXT PRIMARY KEY, session TEXT NOT NULL, fingerprint TEXT NOT NULL,
    status TEXT NOT NULL, receipt TEXT, delivered INTEGER NOT NULL DEFAULT 0
  ); CREATE UNIQUE INDEX IF NOT EXISTS one_running_per_session ON actions(session) WHERE status='running'`);
  const session = hash(sessionId);
  const find = db.prepare('SELECT fingerprint,status,receipt FROM actions WHERE id=?');
  const reserve = db.prepare("INSERT OR IGNORE INTO actions(id,session,fingerprint,status) VALUES (?,?,?,'running')");
  const finish = db.prepare("UPDATE actions SET status=?,receipt=? WHERE id=? AND status='running'");
  const pending = db.prepare('SELECT id,receipt FROM actions WHERE session=? AND delivered=0 AND receipt IS NOT NULL ORDER BY rowid');
  const ack = db.prepare('UPDATE actions SET delivered=1,receipt=NULL WHERE id=?');
  const running = db.prepare("SELECT id FROM actions WHERE session=? AND status='running'");
  let active: { id: string; stop: AbortController; cancellable: boolean } | undefined;
  let sending: Promise<void> | undefined;
  let closed = false;
  const current = (o: T) => !closed && o.sessionId === sessionId && bounded(o.callId, 512) && bounded(o.requestId, 1024)
    && !o.hangup.aborted && !o.interrupted.aborted && o.current() === true;

  function record(id: string, result: Result) {
    const line = result.text.replace(/[\p{Cc}\p{Cf}]/gu, ' ');
    const receipt = `Voice task ${id}: ${result.status} — ${line}`.slice(0, 1024);
    finish.run(result.status, receipt, id);
  }

  async function flush() {
    if (closed) return;
    if (sending) await sending;
    if (closed || sending) return;
    sending = Promise.resolve().then(async () => {
      const unfinished = running.get(session);
      if (!active && unfinished && owner.reconcile) {
        const id = String(unfinished.id);
        const result = await attempt(() => owner.reconcile!(id));
        if (result && ['completed','failed','cancelled','denied'].includes(result.status) && bounded(result.text, 1024)) record(id, result);
      }
      for (const row of pending.all(session)) {
        const id = String(row.id);
        // Lost ACKs retry with identical content and Matrix transaction ID, never re-run Pi.
        if (await attempt(() => owner.sendPrivate(`voice-${id}`, String(row.receipt))) === true) ack.run(id);
      }
    }).finally(() => { sending = undefined; });
    return sending;
  }

  async function handle(input: Request, origin: T): Promise<Result> {
    if (!current(origin) || (input.provisional !== undefined && (input.kind !== 'consult' || input.provisional !== true))) return denied;
    if (!['consult','request_action'].includes(input.kind) || !bounded(input.transcript, 2048) || !bounded(input.interpretation, 1024)
      || !Number.isSafeInteger(input.turn) || input.turn < 1 || !Number.isSafeInteger(input.seq) || input.seq < 1) return clarify;
    const request = Object.freeze({ ...input });
    const action = request.kind === 'request_action';
    const id = hash(session, origin.requestId);
    const fingerprint = hash(request.kind, request.transcript, request.interpretation);
    if (active && active.id !== id) return busy;
    const prior = find.get(id);
    if (prior) {
      if (prior.fingerprint !== fingerprint) return denied;
      try { if (await owner.authorize(request, origin) !== true || !current(origin)) return denied; }
      catch { return denied; }
      if (prior.status === 'running') return active?.id === id ? { status: 'running', text: 'The voice task is already running.' } : unknown;
      return { status: String(prior.status), text: 'Already handled. Check the private receipt.' };
    }
    if (active || running.get(session)) return busy;
    const stop = new AbortController();
    active = { id, stop, cancellable: false };
    let admitted = false;
    try {
      if (await owner.authorize(request, origin) !== true || !current(origin) || stop.signal.aborted) return denied;
      if (action && !reserve.run(id, session, fingerprint).changes) return find.get(id) ? unknown : busy;
      active.cancellable = action;
      admitted = true;
    } catch { return denied; }
    finally { if (!admitted) active = undefined; }
    const progress = (text: string) => {
      if (active?.stop !== stop || !bounded(text, 1024)) return;
      try { if (current(origin)) origin.progress(text); } catch { /* Voice loss is not cancellation. */ }
    };
    const execute = async () => {
      let result = unknown;
      try {
        const reply = await owner.dispatch(request, origin, { id, signal: stop.signal, progress });
        if (final.has(reply.status) && bounded(reply.text, 1024)) result = {status: reply.status, text: reply.text};
      } catch { /* Never claim an effect or a cancellation without Pi confirmation. */ }
      if (action) {
        record(id, result);
        progress(`${result.status}: ${result.text}`.slice(0, 1024));
      }
      return result;
    };
    if (!action) {
      try {
        const reply = await execute();
        return current(origin) ? reply : denied;
      } finally { active = undefined; }
    }
    void execute().then(() => {
      active = undefined;
      return flush();
    }, () => {
      progress(unknown.text);
      active = undefined;
    }).catch(() => { /* Pending receipts are retried on owner startup or reconnect. */ });
    return { status: 'accepted', text: 'Pi accepted the task. Completion is not yet confirmed.' };
  }

  async function cancelCurrent(origin: T, authorize: () => Promise<boolean>): Promise<Result> {
    const task = active;
    if (!task?.cancellable || !current(origin) || await authorize() !== true || active !== task) return denied;
    return cancel(task.id, origin);
  }
  async function cancel(id: string, origin: T): Promise<Result> {
    const task = active;
    if (!current(origin) || !task?.cancellable || task.id !== id || !owner.authorizeCancel) return denied;
    task.cancellable = false;
    if (await owner.authorizeCancel(id, origin) !== true || active !== task || !current(origin)) {
      task.cancellable = true;
      return denied;
    }
    task.stop.abort();
    return {status: 'running', text: 'Cancellation requested; awaiting Pi confirmation.'};
  }
  function close() {
    if (active || sending) return false;
    if (!closed) db.close();
    closed = true;
    return true;
  }
  return { handle, cancel, cancelCurrent, flush, close };
}
