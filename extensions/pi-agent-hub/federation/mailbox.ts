import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { open, rename } from "node:fs/promises";
import { isAbsolute, join, normalize } from "node:path";
import { withAdvisoryLock } from "../../../lib/file-lock.ts";
import { writeFileAtomic } from "../../../lib/file-persistence.ts";
import { assertPrivateFileForRead, auditPrivateDirectory, ensurePrivateDirectory } from "../../../lib/private-local-mode.ts";
import { hasFields, isFederationAddress, isFederationReference, isFederationText, parseFrame } from "../../../lib/transports/federation/protocol.ts";

const MAX_MAILBOX_MESSAGES = 1024;
const READ_BATCH_SIZE = 32;

export interface InboundFederationRoute {
	readonly from: string;
	readonly to: string;
	readonly mailboxPath: string;
}

export function parseInboundFederationRoute(value: unknown): InboundFederationRoute {
	if (!hasFields(value, ["from", "to", "mailboxPath"]) || !isFederationAddress(value.from) ||
		!isFederationAddress(value.to) || value.from.split("/")[0] === value.to.split("/")[0] ||
		typeof value.mailboxPath !== "string" || !isAbsolute(value.mailboxPath) ||
		value.mailboxPath === "/" || value.mailboxPath !== normalize(value.mailboxPath) ||
		value.mailboxPath.includes("\\") || value.mailboxPath.includes("\0")) throw new Error("invalid inbound federation route");
	return { from: value.from, to: value.to, mailboxPath: value.mailboxPath };
}

function pathsFor(route: InboundFederationRoute) {
	const { mailboxPath: base } = parseInboundFederationRoute(route);
	if (!auditPrivateDirectory(base).ok || lstatSync(base).uid !== process.getuid?.()) {
		throw new Error("federation mailbox must be an existing private directory owned by the receiver");
	}
	ensurePrivateDirectory(base);
	return { base, tmp: join(base, "tmp"), new: join(base, "new"), cur: join(base, "cur") };
}

async function sync(path: string) {
	const fd = await open(path, "r");
	try {
		await fd.sync();
	} finally {
		await fd.close();
	}
}

function readRecord(route: InboundFederationRoute, path: string) {
	assertPrivateFileForRead(path);
	const record: unknown = JSON.parse(readFileSync(path, "utf8"));
	if (!hasFields(record, ["from", "to", "text", "ts"]) || record.from !== route.from || record.to !== route.to ||
		!isFederationText(record.text) || typeof record.ts !== "number" || !Number.isFinite(record.ts)) {
		throw new Error("invalid record for federation route");
	}
	return { from: route.from, text: record.text, ts: record.ts };
}

function listReferences(dir: string) {
	return readdirSync(dir).filter(isFederationReference);
}

function listUnread(route: InboundFederationRoute) {
	const { new: dir } = pathsFor(route);
	if (!lstatSync(dir, { throwIfNoEntry: false })) return { dir, references: [] };
	ensurePrivateDirectory(dir);
	return { dir, references: listReferences(dir) };
}

export async function acceptFederatedMessage(route: InboundFederationRoute, frame: unknown) {
	const { to, reference, text } = parseFrame(frame);
	if (to !== route.to) throw new Error("forbidden federation destination");
	const box = pathsFor(route);
	return withAdvisoryLock(join(box.base, "delivery"), async () => {
		for (const dir of [box.tmp, box.new, box.cur]) ensurePrivateDirectory(dir);
		// shortcut: retain cur as the replay ledger; use a separate durable receipt store before adding pruning.
		for (const dir of [box.new, box.cur]) {
			const path = join(dir, reference);
			if (!lstatSync(path, { throwIfNoEntry: false })) continue;
			if (readRecord(route, path).text !== text) throw new Error("conflicting federation replay");
			await sync(dir);
			await sync(box.base);
			return { version: 1, reference } as const;
		}
		if (listReferences(box.new).length + listReferences(box.cur).length >= MAX_MAILBOX_MESSAGES) {
			throw new Error("federation mailbox is full");
		}
		const message = { from: route.from, to, text, ts: Date.now() };
		await writeFileAtomic(join(box.new, reference), JSON.stringify(message), { mode: 0o600, sync: true });
		await sync(box.base);
		return { version: 1, reference } as const;
	});
}

export function countFederatedMessages(route: InboundFederationRoute): number {
	return listUnread(route).references.length;
}

export function readFederatedMessages(route: InboundFederationRoute) {
	const { dir, references } = listUnread(route);
	return references.sort().slice(0, READ_BATCH_SIZE).flatMap((reference) => {
		const path = join(dir, reference);
		try {
			return [{ reference, ...readRecord(route, path) }];
		} catch (error) {
			// The same consumer may have acknowledged this entry after readdir.
			if (!lstatSync(path, { throwIfNoEntry: false })) return [];
			throw error;
		}
	});
}

export async function acknowledgeFederatedMessage(route: InboundFederationRoute, reference: string) {
	if (!isFederationReference(reference)) throw new Error("invalid federation reference");
	const box = pathsFor(route);
	await withAdvisoryLock(join(box.base, "delivery"), async () => {
		const source = join(box.new, reference);
		readRecord(route, source);
		await rename(source, join(box.cur, reference));
		await sync(box.cur);
		await sync(box.new);
	});
}
