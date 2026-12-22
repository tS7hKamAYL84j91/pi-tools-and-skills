/**
 * Offline tests for the Matrix outbound outbox reader
 * (extensions/pi-matrix/outbound-outbox.ts). Uses only the filesystem and
 * node builtins; no services, credentials, or live Matrix.
 *
 * Run:
 *   env -i PATH="$PATH" HOME=/nonexistent \
 *     node --test --test-concurrency=1 tests/matrix-outbound-outbox.test.mjs
 */

import { registerHooks } from "node:module";
registerHooks({
	resolve(specifier, context, next) {
		try {
			return next(specifier, context);
		} catch (err) {
			if (specifier.endsWith(".js") && !specifier.startsWith("node:")) {
				return next(specifier.slice(0, -3) + ".ts", context);
			}
			throw err;
		}
	},
});

import test from "node:test";
import assert from "node:assert/strict";
import {
	chmodSync,
	linkSync,
	mkdtempSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const { readMatrixOutbox } = await import("../extensions/pi-matrix/outbound-outbox.ts");

// ── fixtures ───────────────────────────────────────────────
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);
const PDF = Buffer.from("%PDF-1.7\n1 0 obj\nendobj\n%%EOF");
const OGG = Buffer.from("OggS\x00\x02media");
const WEBM = Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x42, 0x86, 0x81, 0x04, ...Buffer.from("webm"), 1, 2, 3]);
const SVG = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>');
const ELF = Buffer.from([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1, 0, 0, 0]);

function makeOutbox() {
	const dir = mkdtempSync(join(tmpdir(), "outbox-"));
	chmodSync(dir, 0o700);
	const write = (name, bytes, mode = 0o600) => writeFileSync(join(dir, name), bytes, { mode });
	return { dir, write };
}

test("outbox: reads staged PNG/JPEG/PDF/Ogg/WebM with right MIME and msgtype", async () => {
	const { dir, write } = makeOutbox();
	try {
		write("photo.png", PNG);
		write("pic.jpg", JPEG);
		write("doc.pdf", PDF);
		write("note.ogg", OGG);
		write("clip.webm", WEBM);
		for (const [name, mime, msgtype, bytes] of [
			["photo.png", "image/png", "m.image", PNG],
			["pic.jpg", "image/jpeg", "m.image", JPEG],
			["doc.pdf", "application/pdf", "m.file", PDF],
			["note.ogg", "audio/ogg", "m.audio", OGG],
			["clip.webm", "video/webm", "m.video", WEBM],
		]) {
			const result = await readMatrixOutbox(dir, name);
			assert.equal(result.mime, mime, `${name} mime`);
			assert.equal(result.msgtype, msgtype, `${name} msgtype`);
			assert.ok(Buffer.isBuffer(result.bytes), `${name} bytes buffer`);
			assert.deepEqual(result.bytes, bytes, `${name} bytes`);
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("outbox: staged 142809-byte file preserves bytes across read boundaries", async t => {
	const { dir, write } = makeOutbox();
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const bytes = Buffer.concat([PNG, Buffer.alloc(65536, 17), Buffer.alloc(65536, 43), Buffer.alloc(11726, 111)]);
	assert.equal(bytes.length, 142809);
	write("diagram.png", bytes);
	const result = await readMatrixOutbox(dir, "diagram.png");
	assert(result.bytes.equals(bytes));
});

test("outbox: rejects symlinked attachment (O_NOFOLLOW)", async () => {
	const { dir } = makeOutbox();
	const target = join(dir, `outbox-target-${process.pid}-${Math.random()}`);
	try {
		writeFileSync(target, PNG);
		chmodSync(target, 0o600);
		symlinkSync(target, join(dir, "photo.png"));
		await assert.rejects(readMatrixOutbox(dir, "photo.png"), /private regular file/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
		rmSync(target, { force: true });
	}
});

test("outbox: rejects hardlinked attachment (nlink > 1)", async () => {
	const { dir, write } = makeOutbox();
	try {
		write("a.png", PNG);
		linkSync(join(dir, "a.png"), join(dir, "b.png"));
		await assert.rejects(readMatrixOutbox(dir, "b.png"), /private regular file/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("outbox: rejects non-0600 mode", async () => {
	const { dir, write } = makeOutbox();
	try {
		write("photo.png", PNG, 0o644);
		await assert.rejects(readMatrixOutbox(dir, "photo.png"), /private regular file/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("outbox: rejects traversal / non-flat names before opening", async () => {
	const { dir, write } = makeOutbox();
	try {
		write("ok.png", PNG);
		for (const bad of ["../secret", "a/b", "/etc/passwd", "..", ".", "", "-x", "a b", "https://example.invalid/photo.png"]) {
			await assert.rejects(readMatrixOutbox(dir, bad), /unsupported attachment name/);
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("outbox: rejects a missing file and accepts it once staged without settings changes", async t => {
	const { dir, write } = makeOutbox();
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	await assert.rejects(readMatrixOutbox(dir, "photo.png"), /private regular file/);
	write("photo.png", PNG);
	assert((await readMatrixOutbox(dir, "photo.png")).bytes.equals(PNG));
});

test("outbox: rejects oversized attachment at the 8 MiB bound", async () => {
	const { dir, write } = makeOutbox();
	try {
		write("big.png", Buffer.alloc(8 * 1024 * 1024 + 1, 0x89));
		await assert.rejects(readMatrixOutbox(dir, "big.png"), /size limit/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("outbox: rejects disallowed MIME magic (SVG, ELF and mismatched filename)", async () => {
	const { dir, write } = makeOutbox();
	try {
		write("img.svg", SVG);
		write("run", ELF);
		write("not-jpeg.jpg", PNG);
		for (const name of ["img.svg", "run", "not-jpeg.jpg"]) {
			await assert.rejects(readMatrixOutbox(dir, name), /type is not allowed/);
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("outbox: fails closed when the process UID is unavailable", async t => {
	const { dir, write } = makeOutbox();
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	write("photo.png", PNG);
	t.mock.method(process, "geteuid", () => undefined);
	t.mock.method(process, "getuid", () => undefined);
	await assert.rejects(readMatrixOutbox(dir, "photo.png"), /outbox directory/);
});

test("outbox: rejects non-private, relative, or symlinked outbox directory", async () => {
	const { dir, write } = makeOutbox();
	try {
		write("photo.png", PNG);
		const publicDir = mkdtempSync(join(tmpdir(), "outbox-public-"));
		chmodSync(publicDir, 0o744);
		try {
			const alias = join(publicDir, "link");
			symlinkSync(dir, alias);
			for (const bad of [publicDir, ".", alias, join(dir, "..")]) {
				await assert.rejects(readMatrixOutbox(bad, "photo.png"), /outbox directory/);
			}
		} finally {
			rmSync(publicDir, { recursive: true, force: true });
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
