/** One trusted, private ledger per account/room/session. Based on dcaf90cd gemini/actions.ts. */
import { affirmative, type SpeechCheck } from "./spoken-work.js";
import { createHash } from "node:crypto";
import { closeSync, constants, lstatSync, openSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { assertPrivateFileForRead, assertPrivateFileTarget, auditPrivateDirectory } from "../../lib/private-local-mode.js";

export interface WorkScope {
	readonly sessionId: string;
	readonly backend: string;
	readonly roomId: string;
	readonly operator: string;
	readonly bot: string;
	readonly deviceId: string;
}
export type WorkProposal = Readonly<WorkScope & {
	generation: string; requestId: string; confirmationId: string; request: string; confirmation: string;
}>;
export type WorkResult = { id: string; status: "completed" | "submitted" | "failed" | "cancelled"; text: string };
export interface WorkPolicy {
	directory: string;
	verifySpeech?: SpeechCheck;
	observeFinal?(generation: string, text: string, signal: AbortSignal): void;
	dispatch?(id: string, proposal: WorkProposal): Promise<void>;
	/** Independent, exact, fresh utterances plus existing approval gates. Never a model interpretation. */
	review(proposal: WorkProposal, signal: AbortSignal): Promise<{
		decision: "approved" | "clarify" | "denied"; workId: string; verified: WorkProposal;
	} | undefined>;
	/** Authoritative result for this reservation, not assistant prose. */
	outcome(id: string): Promise<WorkResult | undefined>;
	/** Existing fixed private capability. Check current roster and backend at actual transmission. */
	sendPrivate(scope: Readonly<WorkScope>, txnId: string, body: string): Promise<{
		roomId: string; recipient: string; txnId: string; eventId: string;
	} | undefined>;
}
const hash = (...args: string[]) => createHash("sha256").update(JSON.stringify(args)).digest("hex");
const bounded = (s: unknown, limit: number): s is string =>
	typeof s === "string" && s.length <= limit && !!s.trim() && !/[\p{Cc}\p{Cf}]/u.test(s);

export function openVoiceWork(scope: WorkScope, policy: WorkPolicy, current: () => boolean,
	inject: (id: string, request: string) => Promise<void>) {
	const { directory } = policy;
	if (!isAbsolute(directory) || !auditPrivateDirectory(directory).ok || lstatSync(directory).uid !== process.getuid?.()) {
		throw new Error("Private voice directory required");
	}
	const path = join(directory, "voice-work.sqlite");
	assertPrivateFileTarget(path);
	closeSync(openSync(path, constants.O_NOFOLLOW | constants.O_CREAT | constants.O_RDWR, 0o600));
	assertPrivateFileForRead(path);
	const stat = lstatSync(path);
	if (stat.nlink !== 1 || stat.uid !== process.getuid?.()) throw new Error("Unsafe ledger");
	const fixed = Object.freeze({ ...scope });
	const key = hash(scope.sessionId, scope.backend, scope.roomId, scope.operator, scope.bot, scope.deviceId);
	const db = new DatabaseSync(path);
	db.exec(`CREATE TABLE IF NOT EXISTS work (
		id TEXT PRIMARY KEY, scope TEXT NOT NULL, fingerprint TEXT NOT NULL,
		pending INTEGER NOT NULL DEFAULT 1, receipt TEXT, delivered INTEGER NOT NULL DEFAULT 0
	); CREATE UNIQUE INDEX IF NOT EXISTS single_pending ON work(scope) WHERE pending=1;`);
	// Never reserve more work than can be reconciled in one bounded receipt pass.
	const reserve = db.prepare(`INSERT OR IGNORE INTO work(id,scope,fingerprint)
		SELECT ?,?,? WHERE (SELECT count(*) FROM work WHERE scope=? AND delivered=0) < 32`);
	const lookup = db.prepare("SELECT fingerprint FROM work WHERE id=? AND scope=?");
	const running = db.prepare("SELECT id FROM work WHERE scope=? AND pending=1");
	const finishSQL = "UPDATE work SET pending=0,receipt=? WHERE id=? AND scope=? AND pending=1";
	const finish = db.prepare(finishSQL);
	const receipts = db.prepare("SELECT id,receipt FROM work WHERE scope=? AND delivered=0 AND pending=0 ORDER BY rowid LIMIT 32");
	const ack = db.prepare("UPDATE work SET delivered=1,receipt=NULL WHERE id=? AND scope=?");
	let closed = false;
	let sending: Promise<void> | undefined;
	let again = false;
	const valid = () => !closed && current() === true;

	async function boundedCall<T>(run: () => Promise<T>) {
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			return await Promise.race([run(), new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), 3000); })]);
		} catch { return; } finally { clearTimeout(timer); }
	}

	// An accepted job may outlive its Pi binding. Only resolve its original row, never rebind delivery.
	async function resolve(id: string) {
		const outcome = await policy.outcome(id);
		if (outcome?.id !== id || !["completed", "submitted", "failed", "cancelled"].includes(outcome.status) || !bounded(outcome.text, 768)) return false;
		const receipt = `Voice task ${id}: ${outcome.status} — ${outcome.text}`;
		if (!closed) {
			if (finish.run(receipt, id, key).changes && valid()) await deliver(id, receipt);
			return;
		}
		if (!auditPrivateDirectory(directory).ok || lstatSync(directory).uid !== stat.uid) return false;
		assertPrivateFileForRead(path);
		const now = lstatSync(path);
		if (now.dev !== stat.dev || now.ino !== stat.ino || now.uid !== stat.uid || now.nlink !== 1) return false;
		const ledger = new DatabaseSync(path);
		try { ledger.prepare(finishSQL).run(receipt, id, key); }
		finally { ledger.close(); }
	}

	const delivering = new Set<string>();
	async function deliver(id: string, body: string) {
		if (!valid() || delivering.has(id)) return;
		delivering.add(id);
		try {
			const txnId = "voice-" + id;
			const response = await boundedCall(() => policy.sendPrivate(fixed, txnId, body));
			if (valid() && response?.txnId === txnId && response.roomId === fixed.roomId && response.recipient === fixed.operator &&
				bounded(response.eventId, 512) && /^\$\S+$/.test(response.eventId)) ack.run(id, key);
		} finally { delivering.delete(id); }
	}

	async function settle() {
		if (!valid()) return;
		// Only an explicit flush retries previously unacknowledged receipts.
		const retry = receipts.all(key);
		const row = running.get(key);
		if (row) await boundedCall(() => resolve(String(row.id)));
		for (const item of retry) await deliver(String(item.id), String(item.receipt));
	}
	function flush() {
		again = true;
		sending ??= Promise.resolve().then(async () => {
			try {
				while (again && !closed) {
					again = false;
					await settle();
				}
			} catch { /* Uncertain work and ACKs remain pending for reconciliation. */ }
			finally { sending = undefined; }
		});
		return sending;
	}
	return {
		flush,
		close() {
			if (closed) return;
			closed = true;
			db.close();
		},
		async submit(input: WorkProposal, signal: AbortSignal, sameTurn: () => boolean) {
			const proposal = Object.freeze({ ...input });
			const live = () => !signal.aborted && valid() && sameTurn();
			if (!live() || !bounded(proposal.request, 512) || !bounded(proposal.generation, 128) ||
				!bounded(proposal.requestId, 256) || !bounded(proposal.confirmationId, 256) ||
				proposal.requestId === proposal.confirmationId || !(policy.verifySpeech ? affirmative(proposal.confirmation) : /^confirm voice task[.!]?$/i.test(proposal.confirmation)) ||
				Object.entries(fixed).some(([k, v]) => proposal[k as keyof WorkScope] !== v)) return "denied";
			const review = await policy.review(proposal, signal);
			if (!live() || !review) return "denied";
			if (review.decision === "clarify") return "clarify";
			if (review.decision !== "approved" || !bounded(review.workId, 256) ||
				Object.entries(proposal).some(([k, v]) => review.verified?.[k as keyof WorkProposal] !== v)) return "denied";
			// The trusted owner supplies a stable request key across reconnect, not Gemini's function id.
			const id = hash(key, review.workId);
			const fingerprint = hash(proposal.request);
			const prior = lookup.get(id, key);
			if (prior) return prior.fingerprint === fingerprint ? "duplicate" : "denied";
			if (!live() || !reserve.run(id, key, fingerprint, key).changes) return "busy";
			// Once reserved, hangup stops audio only. Never retry an uncertain dispatch.
			const dispatch = async () => policy.dispatch ? policy.dispatch(id, proposal) : inject(id, proposal.request);
			// Follow actual settlement, not a timeout. A separate flush can still reconcile stalled work.
			void dispatch().catch(() => {}).then(async () => {
				if (!closed && running.get(key)?.id !== id) return;
				await resolve(id);
			}).catch(() => { /* Keep the reservation pending for an explicit reconciliation. */ });
			return "accepted";
		},
	};
}
