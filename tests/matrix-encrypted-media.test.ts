/**
 * Offline tests for bounded encrypted Matrix media helpers.
 * Uses the real source and the real matrix-sdk-crypto-wasm (no fake crypto);
 * only transport (download/upload) is injected. Run offline.
 */

import { describe, expect, it, vi } from "vitest";
import { decryptMedia, encryptMedia, type EncryptedMedia } from "../extensions/pi-matrix/encrypted-media.js";

const MAX = 10_000;

async function fixture(maxBytes = MAX): Promise<{ plain: Uint8Array; cipher: Uint8Array; media: EncryptedMedia }> {
	const plain = new Uint8Array(64).map((_, i) => i % 251);
	let cipher: Uint8Array = new Uint8Array();
	const media = await encryptMedia(plain, "m.image", "pic.png", "image/png", maxBytes, async (c) => {
		cipher = c;
		return "mxc://host/mediaid123";
	});
	return { plain, cipher, media };
}

function okBody(cipher: Uint8Array, headers: Record<string, string> = {}): Response {
	return new Response(new Uint8Array(cipher), { status: 200, headers });
}

const okDownload = (cipher: Uint8Array, headers: Record<string, string> = {}) =>
	async (_server: string, _mediaId: string, _signal: AbortSignal) => okBody(cipher, headers);

describe("encryptMedia", () => {
	it("roundtrips through the real SDK and returns matrix file structure", async () => {
		const { plain, cipher, media } = await fixture();
		expect(cipher.byteLength).toBe(plain.byteLength);
		expect(media.msgtype).toBe("m.image");
		expect(media.body).toBe("pic.png");
		expect(media.info).toEqual({ size: 64, mimetype: "image/png" });
		expect(media.file.url).toBe("mxc://host/mediaid123");
		expect(media.file.v).toBe("v2");
		expect(typeof media.file.key).toBe("object");
		expect(typeof media.file.iv).toBe("string");
		expect(typeof (media.file.hashes as { sha256: string }).sha256).toBe("string");

		const out = await decryptMedia(media, MAX, okDownload(cipher), new AbortController().signal);
		expect(Buffer.from(out).equals(Buffer.from(plain))).toBe(true);
	});

	it.each([
		"image/jpeg",
		"image/png",
		"audio/ogg",
		"audio/ogg; codecs=opus",
		"video/mp4",
		"video/webm",
		"application/pdf",
	])("accepts allowed MIME %s", async (mime) => {
		const media = await encryptMedia(new Uint8Array([1, 2]), "m.file", "f", mime, MAX, async () => "mxc://h/i");
		expect(media.info.mimetype).toBe(mime);
	});

	it.each(["text/plain", "image/svg+xml", "image/png; foo=1", "audio/ogg; bad=1", "application/pdf; x=y", ""])(
		"rejects disallowed MIME %s",
		async (mime) => {
			await expect(
				encryptMedia(new Uint8Array([1, 2]), "m.file", "f", mime, MAX, async () => "mxc://h/i"),
			).rejects.toThrow(/MIME|parameter/);
		},
	);

	it("rejects over-cap content before encrypting", async () => {
		await expect(
			encryptMedia(new Uint8Array(11), "m.file", "f", "image/png", 10, async () => "mxc://h/i"),
		).rejects.toThrow(/cap/);
	});

	it("rejects a non-mxc upload result", async () => {
		await expect(
			encryptMedia(new Uint8Array([1]), "m.file", "f", "image/png", MAX, async () => "https://evil/x"),
		).rejects.toThrow(/mxc/);
	});
});

describe("decryptMedia denial", () => {
	it("rejects plaintext URL fallback (no file object)", async () => {
		await expect(decryptMedia({ url: "mxc://host/i", body: "x" }, MAX, okDownload(new Uint8Array()), new AbortController().signal))
			.rejects.toThrow(/plaintext/);
	});

	it("rejects invalid or over-cap declared size before download", async () => {
		const { cipher, media } = await fixture();
		const download = vi.fn(okDownload(cipher));
		for (const size of [undefined, NaN, Infinity, 0, -5, 1.5, MAX + 1, "3"]) {
			const bad = {
				...media,
				info: { ...media.info, size },
				file: { ...media.file },
			};
			await expect(decryptMedia(bad, MAX, download, new AbortController().signal)).rejects.toThrow(/size/);
		}
		expect(download).not.toHaveBeenCalled();
	});

	it("accepts the exact bound but rejects one byte over with zero upload/download attempts", async () => {
		const { cipher, media, plain } = await fixture(64);
		const upload = vi.fn(async () => "mxc://host/unused");
		const download = vi.fn(okDownload(cipher));
		await expect(encryptMedia(plain, "m.image", "x", "image/png", 63, upload)).rejects.toThrow(/cap/);
		await expect(decryptMedia(media, 63, download, AbortSignal.timeout(1000))).rejects.toThrow(/cap/);
		expect(upload).not.toHaveBeenCalled();
		expect(download).not.toHaveBeenCalled();
		expect(await decryptMedia(media, 64, download, AbortSignal.timeout(1000))).toEqual(plain);
	});

	it("rejects a plaintext alternative even alongside a valid encrypted file", async () => {
		const { media, cipher } = await fixture();
		const download = vi.fn(okDownload(cipher));
		await expect(decryptMedia({ ...media, url: media.file.url }, MAX, download, AbortSignal.timeout(1000))).rejects.toThrow(/plaintext/);
		expect(download).not.toHaveBeenCalled();
	});

	it("rejects disallowed MIME on decrypt", async () => {
		const { cipher, media } = await fixture();
		const bad = { ...media, info: { size: media.info.size, mimetype: "application/octet-stream" }, file: { ...media.file } };
		await expect(decryptMedia(bad, MAX, okDownload(cipher), new AbortController().signal)).rejects.toThrow(/MIME/);
	});

	it("rejects MXC/path tricks", async () => {
		const { cipher, media } = await fixture();
		for (const url of [
			"mxc://host/a/b",
			"mxc://host/../x",
			"mxc://host/..",
			"mxc://../x",
			"mxc://host/%2e%2e",
			"mxc://host/x/..",
			"mxc://host/x?y=1",
			"mxc://host/x#frag",
			"mxc:///x",
			"mxc://host/",
			"https://host/x",
			"mxc://ho st/x",
		]) {
			const bad = { ...media, file: { ...media.file, url } };
			await expect(decryptMedia(bad, MAX, okDownload(cipher), new AbortController().signal)).rejects.toThrow(/MXC/);
		}
	});

	it("rejects malformed encryption metadata", async () => {
		const { cipher, media } = await fixture();
		const download = vi.fn(okDownload(cipher));
		const cases: Array<Record<string, unknown>> = [
			{ ...media.file, key: { ...media.file.key, k: "invalid" } },
			{ ...media.file, key: { ...media.file.key, key_ops: ["encrypt"] } },
			{ ...media.file, v: "v1" },
			{ ...media.file, iv: "invalid" },
			{ ...media.file, hashes: { sha256: "invalid" } },
			{ ...media.file, key: "not-an-object" },
			{ ...media.file, v: undefined },
			{ ...media.file, iv: 7 },
			{ ...media.file, hashes: {} },
			{ ...media.file, hashes: undefined },
		];
		for (const file of cases) {
			const bad = { ...media, file };
			await expect(decryptMedia(bad, MAX, download, new AbortController().signal)).rejects.toThrow(/Malformed|Missing/);
		}
		expect(download).not.toHaveBeenCalled();
	});

	it("rejects corrupted ciphertext without a plaintext retry", async () => {
		const { cipher, media } = await fixture();
		cipher[0] = cipher[0]! ^ 1;
		const download = vi.fn(okDownload(cipher));
		await expect(decryptMedia(media, MAX, download, AbortSignal.timeout(1000))).rejects.toThrow(/Hash/);
		expect(download).toHaveBeenCalledTimes(1);
	});

	it("rejects content-length mismatch before reading", async () => {
		const { media } = await fixture();
		const dl = okDownload(new Uint8Array(), { "content-length": String(media.info.size + 5) });
		await expect(decryptMedia(media, MAX, dl, new AbortController().signal)).rejects.toThrow(/content-length/);
	});

	it("rejects short reads during streaming", async () => {
		const { media } = await fixture();
		const dl = okDownload(new Uint8Array(10)); // declared size 64, body 10
		await expect(decryptMedia(media, MAX, dl, new AbortController().signal)).rejects.toThrow(/Short read/);
	});

	it("rejects overrun during streaming", async () => {
		const { media } = await fixture();
		const dl = okDownload(new Uint8Array(200)); // declared size 64, body 200
		await expect(decryptMedia(media, MAX, dl, new AbortController().signal)).rejects.toThrow(/overrun/);
	});

	it("rejects hash mismatch", async () => {
		const { cipher, media } = await fixture();
		const bad = { ...media, file: { ...media.file, hashes: { sha256: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" } } };
		await expect(decryptMedia(bad, MAX, okDownload(cipher), new AbortController().signal)).rejects.toThrow(/Hash/);
	});

	it("honours abort signal before download", async () => {
		const { cipher, media } = await fixture();
		const signal = AbortSignal.abort("cancelled");
		await expect(decryptMedia(media, MAX, okDownload(cipher), signal)).rejects.toThrow(/cancelled/);
	});

	it.each(["abort", "overrun", "length", "status"])("cancels the stream at the first %s failure", async reason => {
		const { media } = await fixture();
		const controller = new AbortController();
		let cancelled = false, reads = 0;
		const stream = new ReadableStream({
			pull(reader) {
				if (++reads === 1) reader.enqueue(new Uint8Array(32));
				else if (reason === "abort") controller.abort(Error("cancelled"));
				else reader.enqueue(new Uint8Array(33));
			},
			cancel() { cancelled = true; },
		}, { highWaterMark: 0 });
		const response = new Response(stream, { status: reason === "status" ? 404 : 200,
			headers: reason === "length" ? { "content-length": "invalid" } : {} });
		await expect(decryptMedia(media, MAX, async () => response, controller.signal)).rejects.toThrow();
		expect(cancelled).toBe(true);
		expect(reads).toBe(reason === "status" || reason === "length" ? 0 : 2);
	});

	it("rejects a download with no body", async () => {
		const { media } = await fixture();
		const dl = async () => new Response(null, { status: 200 });
		await expect(decryptMedia(media, MAX, dl, new AbortController().signal)).rejects.toThrow(/Download failed/);
	});

	it("decrypts an audio/ogg codecs media", async () => {
		const plain = new Uint8Array([9, 8, 7]);
		let cipher: Uint8Array = new Uint8Array();
		const media = await encryptMedia(plain, "m.audio", "clip.ogg", "audio/ogg; codecs=opus", MAX, async (c) => {
			cipher = c;
			return "mxc://host/clip";
		});
		const out = await decryptMedia(media, MAX, okDownload(cipher), new AbortController().signal);
		expect(Buffer.from(out).equals(Buffer.from(plain))).toBe(true);
	});
});
