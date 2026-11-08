/** Advisory display index. Markers contain no records and never authorize actions.
 * Namespace labels are hashed, never interpreted as filesystem paths.
 */
import { createHash } from "node:crypto";
import {
	closeSync,
	constants,
	lstatSync,
	mkdirSync,
	openSync,
	opendirSync,
	unlinkSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";

export const SCOPE_INDEX_DIR = ".scope-index-v1";
const MAX_FILES = 4096;
const MAX_MARKERS = MAX_FILES * 2;
const MARKER =
	/^([a-f0-9]{64})\.([a-f0-9]{64})\.([a-f0-9]+(?:-[a-f0-9]+){4})\.idx$/;
const lastPublished = new Map();
const hash = (value) => createHash("sha256").update(value).digest("hex");
const filenameHashes = new Map();
function filenameKey(filename) {
	let key = filenameHashes.get(filename);
	if (!key) {
		key = hash(filename);
		if (filenameHashes.size < MAX_FILES) filenameHashes.set(filename, key);
	}
	return key;
}
const scopeHashes = new Map();
function scopeKey(kind, value) {
	const key = JSON.stringify([kind, value]);
	let digest = scopeHashes.get(key);
	if (!digest) {
		digest = hash(key);
		if (key.length <= 256 && scopeHashes.size < MAX_FILES)
			scopeHashes.set(key, digest);
	}
	return digest;
}

export function scopeIndexKey(record) {
	if (
		!record ||
		typeof record.id !== "string" ||
		!Number.isSafeInteger(record.pid) ||
		record.pid <= 0
	)
		return null;
	if (record.kind === "external") return scopeKey("ignored", "");
	if (record.namespace != null)
		return typeof record.namespace === "string"
			? scopeKey("namespace", record.namespace)
			: scopeKey("ignored", "");
	const anchor = record.declared_name ?? record.name;
	return typeof anchor === "string"
		? scopeKey("lead", anchor)
		: scopeKey("ignored", "");
}

export function recordStamp(stat) {
	if (
		!stat.isFile() ||
		stat.size > 64n * 1024n ||
		stat.ino <= 0n ||
		(stat.mode & 0o777n) !== 0o600n ||
		(process.getuid && stat.uid !== BigInt(process.getuid())) ||
		typeof stat.mtimeNs !== "bigint" ||
		typeof stat.ctimeNs !== "bigint"
	)
		return null;
	if (stat.mtimeNs < 0n || stat.ctimeNs < 0n) return null;
	const stamp = [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs]
		.map((n) => n.toString(16))
		.join("-");
	return stamp.length <= 100 ? stamp : null;
}

function privateDirectory(path) {
	let current = resolve(path);
	const stat = lstatSync(current, { bigint: true });
	if (
		!stat.isDirectory() ||
		stat.isSymbolicLink() ||
		(stat.mode & 0o777n) !== 0o700n ||
		(process.getuid && stat.uid !== BigInt(process.getuid()))
	)
		throw new Error("Unsafe index directory");
	while (true) {
		if (lstatSync(current).isSymbolicLink())
			throw new Error("Symlinked index path");
		const parent = dirname(current);
		if (parent === current) break;
		current = parent;
	}
	return stat;
}
function entries(path, limit) {
	const dir = opendirSync(path);
	const values = [];
	try {
		for (let entry = dir.readSync(); entry; entry = dir.readSync()) {
			if (values.length === limit) throw new Error("Index scan capped");
			values.push(entry);
		}
	} finally {
		dir.closeSync();
	}
	return values;
}
function safeFilename(filename) {
	return (
		typeof filename === "string" &&
		filename.endsWith(".json") &&
		!/[\\/\0]/.test(filename) &&
		!filename.startsWith(".")
	);
}
const directoryStamp = (stat) =>
	[stat.dev, stat.ino, stat.mtimeNs, stat.ctimeNs].join(":");

/** Publish only after the canonical rename; a missing marker simply causes fallback.
 * `written` identifies the fully written temp file before rename. Do not attach our
 * route to a different writer's replacement, or an ordinary in-place update.
 */
export function publishScopeIndex(registry, filename, route, written) {
	if (!safeFilename(filename) || !/^[a-f0-9]{64}$/.test(route ?? ""))
		return false;
	let createdPath;
	try {
		privateDirectory(registry);
		const canonical = lstatSync(join(registry, filename), { bigint: true });
		if (
			canonical.dev !== written.dev ||
			canonical.ino !== written.ino ||
			canonical.size !== written.size ||
			canonical.mtimeNs !== written.mtimeNs
		)
			return false;
		const stamp = recordStamp(canonical);
		if (!stamp) return false;
		const index = join(registry, SCOPE_INDEX_DIR);
		try {
			mkdirSync(index, { mode: 0o700 });
		} catch (error) {
			if (error.code !== "EEXIST") throw error;
		}
		privateDirectory(index);
		const id = filenameKey(filename),
			name = `${id}.${route}.${stamp}.idx`;
		const key = join(index, id),
			previous = lastPublished.get(key);
		// Bound first-publication cleanup before creating anything. A capped or
		// unreadable index must not grow on every retry of the same publication.
		const obsolete = previous
			? [previous]
			: entries(index, MAX_MARKERS)
					.filter((e) => e.name.startsWith(`${id}.`) && MARKER.test(e.name))
					.map((e) => e.name);
		let fd;
		try {
			fd = openSync(
				join(index, name),
				constants.O_WRONLY |
					constants.O_CREAT |
					constants.O_EXCL |
					constants.O_NOFOLLOW,
				0o600,
			);
			createdPath = join(index, name);
		} catch (error) {
			if (error.code !== "EEXIST") throw error;
			const existing = lstatSync(join(index, name));
			if (
				!existing.isFile() ||
				existing.isSymbolicLink() ||
				existing.size !== 0 ||
				(existing.mode & 0o777) !== 0o600
			)
				throw new Error("Unsafe marker");
		} finally {
			if (fd !== undefined) closeSync(fd);
		}
		// O(1) on subsequent heartbeats. Failed cleanup keeps the prior cache entry
		// and rolls back only this new hint, never the already-committed record.
		for (const old of obsolete)
			if (old !== name) {
				try {
					unlinkSync(join(index, old));
				} catch (error) {
					if (error.code !== "ENOENT") throw error;
				}
			}
		if (lastPublished.size < MAX_FILES || lastPublished.has(key))
			lastPublished.set(key, name);
		return true;
	} catch {
		if (createdPath) {
			try {
				unlinkSync(createdPath);
			} catch {
				/* bounded best effort */
			}
		}
		return false;
	}
}

/** Cleanup only the deleted canonical ID's hints; never delete a record or mailbox. */
export function removeScopeIndex(registry, filename) {
	if (!safeFilename(filename)) return;
	try {
		privateDirectory(registry);
		const index = join(registry, SCOPE_INDEX_DIR);
		privateDirectory(index);
		const id = filenameKey(filename);
		lastPublished.delete(join(index, id));
		for (const entry of entries(index, MAX_MARKERS)) {
			if (entry.name.startsWith(`${id}.`) && MARKER.test(entry.name))
				unlinkSync(join(index, entry.name));
		}
	} catch {
		/* stale hints cannot make a missing canonical ID live */
	}
}

/** Complete stat-checked candidate list, or null for the ordinary full scan.
 * This avoids out-of-scope JSON reads, NOT all O(A) metadata work. Metadata checks
 * are deliberate: legacy/unindexed/in-place writers must not silently disappear.
 */
export function indexedCandidates(registry, scope) {
	try {
		if (typeof scope !== "string") return null;
		const rootBefore = directoryStamp(privateDirectory(registry));
		const index = join(registry, SCOPE_INDEX_DIR);
		const indexBefore = directoryStamp(privateDirectory(index));
		const rootEntries = entries(registry, MAX_FILES + 1).filter(
			(e) => e.name !== SCOPE_INDEX_DIR,
		);
		if (rootEntries.length > MAX_FILES) return null;
		const files = rootEntries.filter(
			(e) =>
				e.isFile() &&
				e.name.endsWith(".json") &&
				e.name !== "namespace-owners.json",
		);
		const byId = new Map();
		for (const entry of entries(index, MAX_MARKERS)) {
			const match = MARKER.exec(entry.name);
			if (!entry.isFile() || !match) return null;
			const values = byId.get(match[1]) ?? [];
			values.push({ route: match[2], stamp: match[3] });
			byId.set(match[1], values);
		}
		const wanted = new Set([
			scopeKey("lead", scope),
			scopeKey("namespace", scope.toLowerCase()),
		]);
		const selected = [];
		for (const file of files) {
			const stamp = recordStamp(
				lstatSync(join(registry, file.name), { bigint: true }),
			);
			if (!stamp) return null;
			const matches = (byId.get(filenameKey(file.name)) ?? []).filter(
				(entry) => entry.stamp === stamp,
			);
			if (matches.length !== 1) return null;
			if (wanted.has(matches[0].route))
				selected.push({ filename: file.name, stamp, route: matches[0].route });
		}
		// Ancestors were checked once above; subsequent fences compare the actual
		// directory identities and change times, not repeated path walks.
		const directoriesUnchanged = () =>
			directoryStamp(lstatSync(registry, { bigint: true })) === rootBefore &&
			directoryStamp(lstatSync(index, { bigint: true })) === indexBefore;
		if (!directoriesUnchanged()) return null;
		const unchanged = () => {
			try {
				return directoriesUnchanged();
			} catch {
				return false;
			}
		};
		return { files: selected, unchanged };
	} catch {
		return null;
	}
}
