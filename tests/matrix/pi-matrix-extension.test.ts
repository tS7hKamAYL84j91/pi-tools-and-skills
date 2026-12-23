/**
 * Tests for the matrix extension.
 *
 * Covers the pure logic units that don't need a live Matrix server:
 *   - mxidLocalpart parsing
 *   - loadMatrixConfig validation, env-var resolution, and default handling
 *
 * The matrix-bot-sdk client itself is not exercised here — that needs a real
 * homeserver. Integration testing happens manually via SETUP.md Phase 2.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { mxidLocalpart } from "../../extensions/pi-matrix/bridge.js";
import { extractMatrixAttachment } from "../../extensions/pi-matrix/attachments.js";
import { MatrixBridgeClient, isTrustedMatrixSender, shouldJoinMatrixInvite } from "../../extensions/pi-matrix/client.js";
import type { MatrixClientAdapter } from "../../extensions/pi-matrix/adapter.js";
import {
	markdownToMatrixContent,
	markdownToMatrixHtml,
	markdownToMatrixPlainText,
} from "../../extensions/pi-matrix/markdown.js";
import { MatrixTransport } from "../../extensions/pi-matrix/transport.js";
import type { MatrixConfig } from "../../extensions/pi-matrix/types.js";
import type { MatrixDownloadClient } from "../../extensions/pi-matrix/attachments.js";
import { isolateMatrixEnv } from "./matrix-env.js";

function createFakeAdapter(overrides: Partial<MatrixClientAdapter> = {}): MatrixClientAdapter {
	return {
		start: vi.fn(async () => {}),
		stop: vi.fn(async () => {}),
		joinRoom: vi.fn(async () => {}),
		leaveRoom: vi.fn(async () => {}),
		sendMessage: vi.fn(async () => ({ eventId: "$event:matrix.org" })),
		isConnected: vi.fn(() => true),
		crypto: null,
		...overrides,
	};
}

// ── mxidLocalpart ───────────────────────────────────────────────

describe("mxidLocalpart", () => {
	it("strips the leading @ and homeserver suffix", () => {
		expect(mxidLocalpart("@jim:matrix.org")).toBe("jim");
	});

	it("handles dotted localparts", () => {
		expect(mxidLocalpart("@jim.smith:matrix.org")).toBe("jim.smith");
	});

	it("handles private hostnames", () => {
		expect(mxidLocalpart("@jim:matrix.tail12345.ts.net")).toBe("jim");
	});

	it("returns the input unchanged when no colon is present", () => {
		expect(mxidLocalpart("@bare")).toBe("bare");
	});

	it("returns the input without the @ when no colon is present", () => {
		expect(mxidLocalpart("nonstandard")).toBe("nonstandard");
	});
});

// ── loadMatrixConfig ────────────────────────────────────────────

describe("loadMatrixConfig", () => {
	let tmpDir: string;
	let projectSettingsPath: string;
	let prevToken: string | undefined;
	let restoreMatrixEnv: (() => void) | undefined;

	beforeEach(() => {
		tmpDir = mkdtempSync(join(tmpdir(), "matrix-config-test-"));
		projectSettingsPath = join(tmpDir, "settings.json");
		prevToken = process.env.MATRIX_TEST_TOKEN;
		process.env.MATRIX_TEST_TOKEN = "syt_test_token";
		// A spawned-agent shell exports launch metadata that suppresses config.
		restoreMatrixEnv = isolateMatrixEnv();
	});

	afterEach(() => {
		if (prevToken === undefined) delete process.env.MATRIX_TEST_TOKEN;
		else process.env.MATRIX_TEST_TOKEN = prevToken;
		restoreMatrixEnv?.();
		restoreMatrixEnv = undefined;
		rmSync(tmpDir, { recursive: true, force: true });
	});

	function writeSettings(matrix: Record<string, unknown>): void {
		writeFileSync(projectSettingsPath, JSON.stringify({ "pi-matrix": matrix }), "utf-8");
	}

	it("returns null when no matrix block is configured", async () => {
		writeFileSync(projectSettingsPath, JSON.stringify({}), "utf-8");
		const { loadMatrixConfig } = await import("../../extensions/pi-matrix/config.js");
		expect(loadMatrixConfig(projectSettingsPath)).toBeNull();
	});

	it("returns null when settings.json does not exist", async () => {
		const { loadMatrixConfig } = await import("../../extensions/pi-matrix/config.js");
		expect(loadMatrixConfig(join(tmpDir, "nope.json"))).toBeNull();
	});

	it("loads a complete config with all required fields and resolves the token from env", async () => {
		writeSettings({
			homeserver: "https://matrix.org",
			userId: "@agent-bot:matrix.org",
			roomId: "!room:matrix.org",

			accessTokenEnv: "MATRIX_TEST_TOKEN",
		});
		const { loadMatrixConfig } = await import("../../extensions/pi-matrix/config.js");
		const config = loadMatrixConfig(projectSettingsPath);

		expect(config).not.toBeNull();
		expect(config?.homeserver).toBe("https://matrix.org");
		expect(config?.userId).toBe("@agent-bot:matrix.org");
		expect(config?.roomId).toBe("!room:matrix.org");
		expect(config?.attachmentCachePath).toContain("matrix-attachments");
		expect(config?.maxAttachmentBytes).toBe(25 * 1024 * 1024);
		expect(config?.allowedMimePrefixes).toContain("image/");
		expect(config?.trustedSenders).toEqual([]);
		expect(config?.allowAnySender).toBe(false);

		expect(config?.accessToken).toBe("syt_test_token");
	});

	it("keeps sync state per room, so one Matrix account serves several agent rooms", async () => {
		writeSettings({
			homeserver: "https://matrix.org",
			userId: "@agent-bot:matrix.org",
			roomId: "!gm-room:matrix.org",
			accessTokenEnv: "MATRIX_TEST_TOKEN",
		});
		const { loadMatrixConfig } = await import("../../extensions/pi-matrix/config.js");
		const a = loadMatrixConfig(projectSettingsPath);

		writeSettings({
			homeserver: "https://matrix.org",
			userId: "@agent-bot:matrix.org",
			roomId: "!other-room:matrix.org",
			accessTokenEnv: "MATRIX_TEST_TOKEN",
		});
		const b = loadMatrixConfig(projectSettingsPath);

		expect(a?.storagePath).toContain("gm-room");
		expect(b?.storagePath).toContain("other-room");
		expect(a?.storagePath).not.toBe(b?.storagePath);
	});

	it("honours an explicit storagePath", async () => {
		writeSettings({
			homeserver: "https://matrix.org",
			userId: "@agent-bot:matrix.org",
			roomId: "!room:matrix.org",
			accessTokenEnv: "MATRIX_TEST_TOKEN",
			storagePath: "/tmp/custom-sync",
		});
		const { loadMatrixConfig } = await import("../../extensions/pi-matrix/config.js");
		expect(loadMatrixConfig(projectSettingsPath)?.storagePath).toBe("/tmp/custom-sync");
	});

	it("keeps defaultStoragePath inside matrix-sync even for dot-only channelLabel", async () => {
		writeSettings({
			homeserver: "https://matrix.org",
			userId: "@agent-bot:matrix.org",
			accessTokenEnv: "MATRIX_TEST_TOKEN",
			channelLabel: "..",
		});
		const { loadMatrixConfig } = await import("../../extensions/pi-matrix/config.js");
		const loaded = loadMatrixConfig(projectSettingsPath);
		expect(loaded?.storagePath).toContain("matrix-sync");
		expect(loaded?.storagePath.endsWith("/matrix")).toBe(true);
	});

	it("is suppressed for a disabled process or a spawned subagent", async () => {
		writeSettings({
			homeserver: "https://matrix.org",
			userId: "@agent-bot:matrix.org",
			roomId: "!room:matrix.org",
			accessTokenEnv: "MATRIX_TEST_TOKEN",
		});
		const { loadMatrixConfig, isMatrixSuppressed } = await import("../../extensions/pi-matrix/config.js");

		expect(isMatrixSuppressed({})).toBe(false);
		expect(isMatrixSuppressed({ PI_MATRIX_DISABLED: "1" })).toBe(true);
		expect(isMatrixSuppressed({ PI_PANOPTICON_PARENT_ID: "1234-abc" })).toBe(true);

		process.env.PI_MATRIX_DISABLED = "1";
		try {
			expect(loadMatrixConfig(projectSettingsPath)).toBeNull();
		} finally {
			delete process.env.PI_MATRIX_DISABLED;
		}
	});

	it("loads custom attachment and sender trust settings", async () => {
		writeSettings({
			homeserver: "https://matrix.org",
			userId: "@agent-bot:matrix.org",
			roomId: "!room:matrix.org",
			accessTokenEnv: "MATRIX_TEST_TOKEN",
			attachmentCachePath: "~/matrix-cache-test",
			maxAttachmentBytes: 1024,
			allowedMimePrefixes: ["image/png", "application/pdf"],
			trustedSenders: ["@user:matrix.org"],
			allowAnySender: true,
		});
		const { loadMatrixConfig } = await import("../../extensions/pi-matrix/config.js");
		const config = loadMatrixConfig(projectSettingsPath);

		expect(config?.attachmentCachePath).toContain("matrix-cache-test");
		expect(config?.maxAttachmentBytes).toBe(1024);
		expect(config?.allowedMimePrefixes).toEqual(["image/png", "application/pdf"]);
		expect(config?.trustedSenders).toEqual(["@user:matrix.org"]);
		expect(config?.allowAnySender).toBe(true);
	});

	it("loads a shared room with its mention gate and lower-cases the names", async () => {
		writeSettings({
			homeserver: "https://matrix.org",
			userId: "@agent-bot:matrix.org",
			roomId: "!private:matrix.org",
			sharedRoomId: "!shared:matrix.org",
			mentionNames: ["Lead-A", "gemma"],
			accessTokenEnv: "MATRIX_TEST_TOKEN",
		});
		const { loadMatrixConfig } = await import("../../extensions/pi-matrix/config.js");
		const config = loadMatrixConfig(projectSettingsPath);

		expect(config?.roomId).toBe("!private:matrix.org");
		expect(config?.sharedRoomId).toBe("!shared:matrix.org");
		expect(config?.mentionNames).toEqual(["lead-a", "gemma"]);
		expect(config?.mentionAll).toBe(true);
	});

	it("keeps only valid native mention ids and defaults to none", async () => {
		const { loadMatrixConfig } = await import("../../extensions/pi-matrix/config.js");
		writeSettings({
			homeserver: "https://matrix.org", userId: "@agent-bot:matrix.org",
			roomId: "!private:matrix.org", sharedRoomId: "!shared:matrix.org",
			mentionNames: ["lead-a"],
			mentionUserIds: [" @lead-a:matrix.org ", "not-an-mxid", 7, "", "@Lead-C:matrix.org"],
			accessTokenEnv: "MATRIX_TEST_TOKEN",
		});
		expect(loadMatrixConfig(projectSettingsPath)?.mentionUserIds).toEqual([
			"@lead-a:matrix.org", "@Lead-C:matrix.org",
		]);
		writeSettings({
			homeserver: "https://matrix.org", userId: "@agent-bot:matrix.org",
			roomId: "!private:matrix.org", accessTokenEnv: "MATRIX_TEST_TOKEN",
		});
		expect(loadMatrixConfig(projectSettingsPath)?.mentionUserIds).toEqual([]);
	});

	it("loads a dedicated credential through the wrapper, ignores stale env and fails closed", async () => {
		const dir = mkdtempSync(join(tmpdir(), "matrix-own-token-"));
		const bin = join(dir, "coas-secrets");
		const log = join(dir, "argv.log");
		const previous = process.env.COAS_SECRETS_BIN;
		process.env.COAS_SECRETS_BIN = bin;
		try {
			writeFileSync(bin, `#!/bin/sh\nprintf '%s\\n' "$*" > '${log}'\nprintf '%s\\n' 'dummy_dedicated_token'\n`, { mode: 0o700 });
			writeSettings({
				homeserver: "https://matrix.org", userId: "@chief:matrix.org",
				roomId: "!private:matrix.org", accessTokenEnv: "MATRIX_TEST_TOKEN",
				tokenSecret: "matrix-token-chief",
			});
			const { loadMatrixConfig } = await import("../../extensions/pi-matrix/config.js");
			const config = loadMatrixConfig(projectSettingsPath);
			expect(config?.accessToken).toBe("dummy_dedicated_token");
			expect(config?.verifyIdentity).toBe(true);
			expect(readFileSync(log, "utf8").trim()).toBe("get matrix-token-chief");
			expect(readFileSync(log, "utf8")).not.toContain("dummy_dedicated_token");
			process.env.COAS_SECRETS_BIN = join(dir, "missing");
			expect(() => loadMatrixConfig(projectSettingsPath)).toThrow(/refusing to fall back/);
		} finally {
			if (previous === undefined) delete process.env.COAS_SECRETS_BIN;
			else process.env.COAS_SECRETS_BIN = previous;
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("refuses an ungated shared room, a non-room id, or a shared room equal to the private one", async () => {
		const { loadMatrixConfig } = await import("../../extensions/pi-matrix/config.js");

		writeSettings({
			homeserver: "https://matrix.org",
			userId: "@agent-bot:matrix.org",
			roomId: "!private:matrix.org",
			sharedRoomId: "!shared:matrix.org",
			accessTokenEnv: "MATRIX_TEST_TOKEN",
		});
		expect(() => loadMatrixConfig(projectSettingsPath)).toThrow(/mentionNames/);

		writeSettings({
			homeserver: "https://matrix.org",
			userId: "@agent-bot:matrix.org",
			roomId: "!private:matrix.org",
			sharedRoomId: "shared:matrix.org",
			mentionNames: ["lead-a"],
			accessTokenEnv: "MATRIX_TEST_TOKEN",
		});
		expect(() => loadMatrixConfig(projectSettingsPath)).toThrow(/sharedRoomId/);

		writeSettings({
			homeserver: "https://matrix.org",
			userId: "@agent-bot:matrix.org",
			roomId: "!same:matrix.org",
			sharedRoomId: "!same:matrix.org",
			mentionNames: ["lead-a"],
			accessTokenEnv: "MATRIX_TEST_TOKEN",
		});
		expect(() => loadMatrixConfig(projectSettingsPath)).toThrow(/must differ/);

		writeSettings({
			homeserver: "https://matrix.org",
			userId: "@agent-bot:matrix.org",
			roomId: "!private:matrix.org",
			sharedRoomId: "!shared:matrix.org",
			mentionNames: ["../../etc/passwd"],
			accessTokenEnv: "MATRIX_TEST_TOKEN",
		});
		expect(() => loadMatrixConfig(projectSettingsPath)).toThrow(/mentionNames/);
	});

	it("throws when maxAttachmentBytes is invalid", async () => {
		writeSettings({
			homeserver: "https://matrix.org",
			userId: "@agent-bot:matrix.org",
			roomId: "!room:matrix.org",
			accessTokenEnv: "MATRIX_TEST_TOKEN",
			maxAttachmentBytes: 0,
		});
		const { loadMatrixConfig } = await import("../../extensions/pi-matrix/config.js");
		expect(() => loadMatrixConfig(projectSettingsPath)).toThrow(/maxAttachmentBytes/);
	});

	it("throws when a required field is missing", async () => {
		writeSettings({
			userId: "@agent-bot:matrix.org",
		});
		const { loadMatrixConfig } = await import("../../extensions/pi-matrix/config.js");
		expect(() => loadMatrixConfig(projectSettingsPath)).toThrow(/homeserver/);
	});

	it("throws when userId is not a Matrix MXID", async () => {
		writeSettings({
			homeserver: "https://matrix.org",
			userId: "agent-bot",
			roomId: "!room:matrix.org",

			accessTokenEnv: "MATRIX_TEST_TOKEN",
		});
		const { loadMatrixConfig } = await import("../../extensions/pi-matrix/config.js");
		expect(() => loadMatrixConfig(projectSettingsPath)).toThrow(/MXID/);
	});

	it("throws when roomId is not a Matrix room ID", async () => {
		writeSettings({
			homeserver: "https://matrix.org",
			userId: "@agent-bot:matrix.org",
			roomId: "room:matrix.org",

			accessTokenEnv: "MATRIX_TEST_TOKEN",
		});
		const { loadMatrixConfig } = await import("../../extensions/pi-matrix/config.js");
		expect(() => loadMatrixConfig(projectSettingsPath)).toThrow(/room ID/);
	});

	it("throws when the access token env var is not set", async () => {
		writeSettings({
			homeserver: "https://matrix.org",
			userId: "@agent-bot:matrix.org",
			roomId: "!room:matrix.org",

			accessTokenEnv: "MATRIX_THIS_VAR_IS_NOT_SET_DELIBERATELY",
		});
		const { loadMatrixConfig } = await import("../../extensions/pi-matrix/config.js");
		expect(() => loadMatrixConfig(projectSettingsPath)).toThrow(
			/MATRIX_THIS_VAR_IS_NOT_SET_DELIBERATELY/,
		);
	});
});

// ── attachments ────────────────────────────────────────────────

function makeAttachmentConfig(attachmentCachePath: string, overrides: Partial<MatrixConfig> = {}): MatrixConfig {
	return {
		homeserver: "https://matrix.org",
		userId: "@agent-bot:matrix.org",
		roomId: "!room:matrix.org",
		accessToken: "syt_test_token",
		storagePath: attachmentCachePath,
		attachmentCachePath,
		maxAttachmentBytes: 1024,
		allowedMimePrefixes: ["image/", "application/pdf", "text/"],
		channelLabel: "matrix",
		trustedSenders: ["@user:matrix.org"],
		allowAnySender: false,
		ingress: {},
		...overrides,
	};
}

function makeDownloadClient(): MatrixDownloadClient {
	return {};
}

function mockFetchResponse(data = "file-bytes", contentType = "image/png", contentLength?: string): ReturnType<typeof vi.fn> {
	const headers = new Headers({ "content-type": contentType });
	if (contentLength !== undefined) headers.set("content-length", contentLength);
	const fetchMock = vi.fn(async () => new Response(data, { status: 200, headers }));
	vi.stubGlobal("fetch", fetchMock);
	return fetchMock;
}

describe("Matrix attachment extraction", () => {
	let tmpDir: string;

	beforeEach(() => {
		tmpDir = mkdtempSync(join(tmpdir(), "matrix-attachment-test-"));
	});

	afterEach(() => {
		vi.unstubAllGlobals();
		rmSync(tmpDir, { recursive: true, force: true });
	});

	it("downloads image events to a sanitized local cache path", async () => {
		const config = makeAttachmentConfig(tmpDir);
		const client = makeDownloadClient();
		const fetchMock = mockFetchResponse("png", "image/png");
		const attachment = await extractMatrixAttachment(config, client, "!room:matrix.org", {
			sender: "@user:matrix.org",
			event_id: "$event/image",
			origin_server_ts: 123,
			content: {
				msgtype: "m.image",
				body: "../kitten.png",
				url: "mxc://matrix.org/media-id",
				info: { mimetype: "image/png", size: 3 },
			},
		});

		expect(fetchMock).toHaveBeenCalledWith(
			"https://matrix.org/_matrix/client/v1/media/download/matrix.org/media-id?allow_remote=true",
			expect.objectContaining({ headers: { Authorization: "Bearer syt_test_token" } }),
		);
		expect(attachment?.filename).toBe("kitten.png");
		expect(attachment?.localPath).toContain(tmpDir);
		expect(attachment?.mxcUrl).toBe("mxc://matrix.org/media-id");
		expect(attachment?.eventId).toBe("$event/image");
		expect(attachment?.error).toBeUndefined();
		expect(readFileSync(attachment?.localPath ?? "", "utf8")).toBe("png");
		// Media sent by the human is cached in a private directory, not an
		// umask-default one (mode is asserted without the setuid/sticky bits).
		expect(statSync(dirname(attachment?.localPath ?? "")).mode & 0o777).toBe(0o700);
	});

	it("surfaces disallowed MIME types without downloading", async () => {
		const config = makeAttachmentConfig(tmpDir, { allowedMimePrefixes: ["application/pdf"] });
		const client = makeDownloadClient();
		const fetchMock = mockFetchResponse();
		const attachment = await extractMatrixAttachment(config, client, "!room:matrix.org", {
			sender: "@user:matrix.org",
			event_id: "$event/js",
			content: {
				msgtype: "m.file",
				body: "script.js",
				url: "mxc://matrix.org/script",
				info: { mimetype: "application/javascript", size: 10 },
			},
		});

		expect(fetchMock).not.toHaveBeenCalled();
		expect(attachment?.localPath).toBeUndefined();
		expect(attachment?.error).toContain("MIME type not allowed");
	});

	it("surfaces oversize declared attachments without downloading", async () => {
		const config = makeAttachmentConfig(tmpDir, { maxAttachmentBytes: 4 });
		const client = makeDownloadClient();
		const fetchMock = mockFetchResponse();
		const attachment = await extractMatrixAttachment(config, client, "!room:matrix.org", {
			sender: "@user:matrix.org",
			event_id: "$event/big",
			content: {
				msgtype: "m.file",
				body: "big.pdf",
				url: "mxc://matrix.org/big",
				info: { mimetype: "application/pdf", size: 5 },
			},
		});

		expect(fetchMock).not.toHaveBeenCalled();
		expect(attachment?.error).toContain("maxAttachmentBytes");
	});

	it("surfaces oversize downloaded attachments without writing", async () => {
		const config = makeAttachmentConfig(tmpDir, { maxAttachmentBytes: 4 });
		const client = makeDownloadClient();
		mockFetchResponse("12345", "application/pdf");
		const attachment = await extractMatrixAttachment(config, client, "!room:matrix.org", {
			sender: "@user:matrix.org",
			event_id: "$event/lying-size",
			content: {
				msgtype: "m.file",
				body: "small.pdf",
				url: "mxc://matrix.org/lying-size",
				info: { mimetype: "application/pdf", size: 3 },
			},
		});

		expect(attachment?.localPath).toBeUndefined();
		expect(attachment?.error).toContain("maxAttachmentBytes");
		expect(existsSync(join(tmpDir, "!room_matrix.org"))).toBe(false);
	});

	it("rejects missing response MIME when allowlist is configured", async () => {
		const config = makeAttachmentConfig(tmpDir, { allowedMimePrefixes: ["image/"] });
		const client = makeDownloadClient();
		mockFetchResponse("bytes", "application/octet-stream");
		const attachment = await extractMatrixAttachment(config, client, "!room:matrix.org", {
			sender: "@user:matrix.org",
			event_id: "$event/no-mime",
			content: {
				msgtype: "m.image",
				body: "photo",
				url: "mxc://matrix.org/no-mime",
				info: { size: 4 },
			},
		});

		expect(attachment?.localPath).toBeUndefined();
		expect(attachment?.error).toContain("MIME type not allowed");
	});

	it("requires exact matches for concrete MIME allowlist entries", async () => {
		const config = makeAttachmentConfig(tmpDir, { allowedMimePrefixes: ["application/pdf"] });
		const client = makeDownloadClient();
		const fetchMock = mockFetchResponse();
		const attachment = await extractMatrixAttachment(config, client, "!room:matrix.org", {
			sender: "@user:matrix.org",
			event_id: "$event/fake-pdf",
			content: {
				msgtype: "m.file",
				body: "fake.pdf",
				url: "mxc://matrix.org/fake-pdf",
				info: { mimetype: "application/pdf-malicious", size: 4 },
			},
		});

		expect(fetchMock).not.toHaveBeenCalled();
		expect(attachment?.error).toContain("MIME type not allowed");
	});

	it("defers encrypted media even when the SDK crypto helper is available", async () => {
		const config = makeAttachmentConfig(tmpDir, { allowedMimePrefixes: ["application/octet-stream"] });
		const decryptMedia = vi.fn(async () => Buffer.from("decrypted"));
		const client: MatrixDownloadClient = {
			crypto: { decryptMedia },
		};
		const attachment = await extractMatrixAttachment(config, client, "!room:matrix.org", {
			sender: "@user:matrix.org",
			event_id: "$event/secret",
			content: {
				msgtype: "m.file",
				body: "secret.bin",
				file: { url: "mxc://matrix.org/encrypted" },
				info: { mimetype: "application/octet-stream", size: 9 },
			},
		});

		expect(decryptMedia).not.toHaveBeenCalled();
		expect(attachment?.encrypted).toBe(true);
		expect(attachment?.localPath).toBeUndefined();
		expect(attachment?.error).toContain("bounded download path");
	});

	it("surfaces encrypted media as an error when crypto is unavailable", async () => {
		const config = makeAttachmentConfig(tmpDir, { allowedMimePrefixes: ["application/octet-stream"] });
		const client = makeDownloadClient();
		const attachment = await extractMatrixAttachment(config, client, "!room:matrix.org", {
			sender: "@user:matrix.org",
			event_id: "$event/no-crypto",
			content: {
				msgtype: "m.file",
				body: "secret.bin",
				file: { url: "mxc://matrix.org/encrypted" },
				info: { mimetype: "application/octet-stream", size: 9 },
			},
		});

		expect(attachment?.localPath).toBeUndefined();
		expect(attachment?.error).toContain("Encrypted Matrix media download is deferred");
	});
});

// ── outbound formatting ───────────────────────────────────────

describe("Matrix outbound formatting", () => {
	it("converts Markdown blocks and inline styles to Matrix HTML", () => {
		const markdown = [
			"# Title **bold**",
			"",
			"Paragraph with *italic*, <u>under</u>, ~~gone~~, and `x < y`.",
			"- one",
			"* two",
			"1. first",
			"2. second",
			"> quoted **text**",
			"---",
			"```",
			"const value = \"<safe>\";",
			"```",
		].join("\n");

		expect(markdownToMatrixHtml(markdown)).toBe(
			'<h1>Title <strong>bold</strong></h1><p>Paragraph with <em>italic</em>, <u>under</u>, <del>gone</del>, and <code>x &lt; y</code>.</p><ul><li>one</li><li>two</li></ul><ol><li>first</li><li>second</li></ol><blockquote>quoted <strong>text</strong></blockquote><hr /><pre><code>const value = &quot;&lt;safe&gt;&quot;;</code></pre>',
		);
	});

	it("builds a clean plain-text fallback", () => {
		expect(markdownToMatrixPlainText("## Work\n- **done**\n1. `next`\n> note\n---")).toBe(
			"Work\n• done\n1. next\n› note\n──────────",
		);
	});

	it("escapes raw HTML while allowing simple underline tags", () => {
		expect(markdownToMatrixHtml("**<tag>** & <u>ok</u>")).toBe(
			"<p><strong>&lt;tag&gt;</strong> &amp; <u>ok</u></p>",
		);
	});

	it("returns standard Matrix custom HTML content", () => {
		expect(markdownToMatrixContent("**hello**")).toEqual({
			msgtype: "m.text",
			body: "hello",
			format: "org.matrix.custom.html",
			formatted_body: "<p><strong>hello</strong></p>",
		});
	});

	it("sends Matrix messages with formatted HTML payloads", async () => {
		const adapter = createFakeAdapter({
			sendMessage: vi.fn(async () => ({ eventId: "$event/formatted" })),
		});
		const bridgeClient = new MatrixBridgeClient(makeAttachmentConfig("/tmp"), adapter);

		const result = await bridgeClient.sendTo("!room:matrix.org", "**hello**");

		expect(result.eventId).toBe("$event/formatted");
		expect(adapter.sendMessage).toHaveBeenCalledWith("!room:matrix.org", {
			msgtype: "m.text",
			body: "hello",
			format: "org.matrix.custom.html",
			formatted_body: "<p><strong>hello</strong></p>",
		});
	});
});

// ── inbound message and transport compatibility ────────────────

describe("Matrix inbound message handling", () => {
	afterEach(() => {
		vi.unstubAllGlobals();
	});

	function buildInbound(
		client: MatrixBridgeClient,
		roomId: string,
		sender: string,
		eventId: string,
		content: Record<string, unknown>,
		overrides: Partial<{ timestampMs: number; isHistorical: boolean; isLocalEcho: boolean }> = {},
	): Promise<unknown> {
		return (client as unknown as { buildInboundMessage: (event: unknown) => Promise<unknown> }).buildInboundMessage({
			roomId,
			sender,
			eventId,
			timestampMs: overrides.timestampMs ?? Date.now(),
			content,
			isHistorical: overrides.isHistorical ?? false,
			isLocalEcho: overrides.isLocalEcho ?? false,
		});
	}

	it("denies messages and DM invites by default when trustedSenders is empty", async () => {
		const config = makeAttachmentConfig("/tmp", { trustedSenders: [] });
		const client = new MatrixBridgeClient(config, createFakeAdapter());

		const msg = await buildInbound(client, "!dm:matrix.org", "@stranger:matrix.org", "$event/stranger", {
			msgtype: "m.text",
			body: "hello",
		});

		expect(msg).toBeNull();
		expect(isTrustedMatrixSender(config, "@stranger:matrix.org")).toBe(false);
		expect(shouldJoinMatrixInvite(config, "!dm:matrix.org", "@stranger:matrix.org")).toBe(false);
	});

	it("allows any sender only when allowAnySender is explicit", async () => {
		const config = makeAttachmentConfig("/tmp", { trustedSenders: [], allowAnySender: true });
		const client = new MatrixBridgeClient(config, createFakeAdapter());

		const msg = await buildInbound(client, "!room:matrix.org", "@dev:matrix.org", "$event/dev", {
			msgtype: "m.text",
			body: "dev hello",
		});

		expect((msg as { senderMxid?: string })?.senderMxid).toBe("@dev:matrix.org");
		expect(isTrustedMatrixSender(config, "@dev:matrix.org")).toBe(true);
		expect(shouldJoinMatrixInvite(config, "!room:matrix.org", "@dev:matrix.org")).toBe(true);
	});

	it("drops traffic from rooms other than the configured room", async () => {
		const client = new MatrixBridgeClient(makeAttachmentConfig("/tmp"), createFakeAdapter());

		const foreign = await buildInbound(client, "!other:matrix.org", "@user:matrix.org", "$event/foreign", {
			msgtype: "m.text",
			body: "another agent's room",
		});
		const bound = await buildInbound(client, "!room:matrix.org", "@user:matrix.org", "$event/bound", {
			msgtype: "m.text",
			body: "mine",
		});

		expect(foreign).toBeNull();
		expect((bound as { body?: string })?.body).toBe("mine");
	});

	it("allows trusted senders and denies untrusted senders", async () => {
		const client = new MatrixBridgeClient(makeAttachmentConfig("/tmp"), createFakeAdapter());
		const trustedMsg = await buildInbound(client, "!room:matrix.org", "@user:matrix.org", "$event/trusted", {
			msgtype: "m.text",
			body: "trusted",
		});
		const untrustedMsg = await buildInbound(client, "!room:matrix.org", "@stranger:matrix.org", "$event/untrusted", {
			msgtype: "m.text",
			body: "untrusted",
		});

		expect((trustedMsg as { body?: string })?.body).toBe("trusted");
		expect(untrustedMsg).toBeNull();
	});

	it("joins an unbound room only for a trusted inviter and always drops foreign messages", async () => {
		const config = makeAttachmentConfig("/tmp", { trustedSenders: ["@user:matrix.org"], roomId: undefined });
		const client = new MatrixBridgeClient(config, createFakeAdapter());

		const msg = await buildInbound(client, "!room:matrix.org", "@stranger:matrix.org", "$event/approved-room-stranger", {
			msgtype: "m.text",
			body: "room hello",
		});

		expect(shouldJoinMatrixInvite(config, "!new:matrix.org", "@user:matrix.org")).toBe(true);
		expect(shouldJoinMatrixInvite(config, "!new:matrix.org", "@stranger:matrix.org")).toBe(false);
		expect(msg).toBeNull();
	});

	it("keeps text messages backwards compatible", async () => {
		const client = new MatrixBridgeClient(makeAttachmentConfig("/tmp"), createFakeAdapter());
		const msg = await buildInbound(client, "!room:matrix.org", "@user:matrix.org", "$event/text", {
			msgtype: "m.text",
			body: "hello",
		}, { timestampMs: 42 });

		expect(msg).toEqual({
			roomId: "!room:matrix.org",
			senderMxid: "@user:matrix.org",
			body: "hello",
			eventId: "$event/text",
			timestampMs: 42,
			attachments: undefined,
		});
	});

	it("builds media messages with attachment error metadata", async () => {
		const client = new MatrixBridgeClient(
			makeAttachmentConfig("/tmp", { allowedMimePrefixes: ["application/pdf"] }),
			createFakeAdapter(),
		);
		const fetchMock = mockFetchResponse();
		const msg = await buildInbound(client, "!room:matrix.org", "@user:matrix.org", "$event/media-error", {
			msgtype: "m.image",
			body: "photo.png",
			url: "mxc://matrix.org/photo",
			info: { mimetype: "image/png", size: 5 },
		}, { timestampMs: 43 });

		expect(fetchMock).not.toHaveBeenCalled();
		expect((msg as { body?: string })?.body).toBe("photo.png");
		expect((msg as { attachments?: Array<{ error?: string }> })?.attachments?.[0]?.error).toContain("MIME type not allowed");
	});

	it("preserves attachment records through MatrixTransport", () => {
		const transport = new MatrixTransport({} as MatrixBridgeClient);
		transport.pushInbound({
			roomId: "!room:matrix.org",
			senderMxid: "@user:matrix.org",
			body: "see file",
			eventId: "$event/file",
			timestampMs: 55,
			attachments: [{
				kind: "file",
				filename: "doc.pdf",
				mimeType: "application/pdf",
				sizeBytes: 12,
				localPath: "/tmp/doc.pdf",
				mxcUrl: "mxc://matrix.org/doc",
				eventId: "$event/file",
			}],
		});

		const messages = transport.receive("agent-id");
		expect(messages[0]?.text).toBe("see file");
		expect(messages[0]?.attachments?.[0]?.localPath).toBe("/tmp/doc.pdf");
	});
});
