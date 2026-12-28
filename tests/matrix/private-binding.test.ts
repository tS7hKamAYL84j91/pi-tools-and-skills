import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { loadMatrixConfig, matrixOutboxFor } from "../../extensions/pi-matrix/config.js";
import { sendMatrixAttachment } from "../../extensions/pi-matrix/outbound.js";
import { pinnedFetch, verifyBackend, verifyRoomState } from "../../extensions/pi-matrix/private-binding.js";
import { resolveSecretToken } from "../../extensions/pi-matrix/secret-token.js";

vi.mock("../../extensions/pi-matrix/secret-token.js", () => ({ resolveSecretToken: vi.fn(() => "offline") }));
vi.mock("../../extensions/pi-matrix/outbound-outbox.js", () => ({ readMatrixOutbox: async () => ({ bytes: Buffer.from("fixture"), mime: "image/png", msgtype: "m.image" }) }));
const homeserver = "https://example.invalid", userId = "@bot:example.invalid", peer = "@peer:example.invalid";
const raw = { homeserver, userId, roomId: "!private:example.invalid", trustedSenders: [peer], tokenSecret: "fixture", privateBinding: { deviceId: "BOT", backend: "new" } };
const state = [ { type: "m.room.join_rules", state_key: "", content: { join_rule: "invite" } },
	...[userId, peer].map(state_key => ({ type: "m.room.member", state_key, content: { membership: "join" } })) ];
function load(settings: object = raw) {
	const dir = mkdtempSync(join(tmpdir(), "pin-"));
	try {
		const path = join(dir, "settings.json");
		writeFileSync(path, JSON.stringify({ "pi-matrix": settings }));
		vi.stubEnv("PI_MATRIX_PRIVATE_BINDING_SHA256", createHash("sha256").update(JSON.stringify(settings)).digest("hex"));
		return loadMatrixConfig(path)!;
	} finally { rmSync(dir, { recursive: true, force: true }); }
}
afterEach(() => { vi.clearAllMocks(); vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

test("pinned launcher cannot inherit global or alternate settings", () => {
	vi.stubEnv("PI_MATRIX_PRIVATE_BINDING_SHA256", "0".repeat(64));
	expect(() => loadMatrixConfig("/nonexistent/settings.json")).toThrow(/refusing fallback/);
	for (const override of [{ privateBinding: undefined }, { allowAnySender: true }, { sharedRoomId: "!extra" }, { accessTokenEnv: "OTHER" }, { trustedSenders: [peer, null] }]) {
		expect(() => load({ ...raw, ...override })).toThrow();
	}
	expect(resolveSecretToken).not.toHaveBeenCalled();
});

test("group settings require an exact roster, separate room and own mentions before token resolution", () => {
	const members = [userId, peer, "@other:example.invalid"];
	const group = { ...raw, sharedRoomId: "!eo:example.invalid", mentionNames: ["bot"], mentionAll: false,
		privateBinding: { ...raw.privateBinding, sharedMembers: members } };
	for (const override of [
		{ sharedRoomId: raw.roomId }, { sharedRoomId: undefined }, { sharedRoomId: "!eo/path" },
		{ mentionAll: undefined }, { mentionUserIds: [peer] }, { mentionNames: ["all"] }, { trustedSenders: [peer, members[2]] },
		...[undefined, members.slice(0, 2), [...members, peer], [peer, userId, null], [peer, members[2], "@x:test"], [userId, members[2], "@x:test"]]
			.map(sharedMembers => ({ privateBinding: { ...raw.privateBinding, sharedMembers } })),
	]) expect(() => load({ ...group, ...override })).toThrow();
	expect(resolveSecretToken).not.toHaveBeenCalled();
	const config = load(group);
	expect(config.privateBinding?.sharedMembers).toEqual(members);
	expect(config.storagePath).not.toBe(load().storagePath);
	expect(config.storagePath).not.toBe(load({ ...group, sharedRoomId: "!other:test" }).storagePath);
});

test("distinct binding state, no direct third-party fetch or query token", () => {
	const a = load(), b = load({ ...raw, privateBinding: { deviceId: "BOT", backend: "other" } });
	expect(a.storagePath).not.toBe(b.storagePath);
	expect(a.attachmentCachePath).not.toBe(b.attachmentCachePath);
	expect(matrixOutboxFor(a)?.directory).not.toBe(matrixOutboxFor(b)?.directory);
	vi.stubGlobal("fetch", vi.fn());
	for (const url of ["https://other.invalid/_matrix/client", `${homeserver}/_matrix/client?access_token=fixture`]) expect(() => pinnedFetch(a, url)).toThrow();
	expect(fetch).not.toHaveBeenCalled();
});

test("wrong backend probe contains no authentication", async () => {
	vi.stubGlobal("fetch", vi.fn(async () => Response.json({}, { headers: { "X-CoAS-Matrix-Backend": "old" } })));
	await expect(verifyBackend(homeserver, "new")).rejects.toThrow();
	const [url, init] = vi.mocked(fetch).mock.calls[0]!;
	expect(url).toBe(`${homeserver}/_matrix/client/versions`);
	expect(init?.headers).toBeUndefined();
	expect(init?.redirect).toBe("error");
});

test.each([{ device_id: "OTHER" }, { device_id: "BOT", is_guest: true }, {}])("no upload for invalid device %j", async who => {
	const config = load(); config.outbox = matrixOutboxFor(config);
	vi.stubGlobal("fetch", vi.fn(async () => Response.json({ user_id: userId, ...who })));
	await expect(sendMatrixAttachment(config, "", "fixture.png", new AbortController().signal)).rejects.toThrow();
	expect(fetch).toHaveBeenCalledTimes(1);
	expect(vi.mocked(fetch).mock.calls[0]![0]).toBe(`${homeserver}/_matrix/client/v3/account/whoami`);
});

test("reject encryption, nonprivate state, new members and pending invites", () => {
	verifyRoomState(state, userId, peer);
	for (const item of [{ type: "m.room.encryption" }, { type: "m.room.history_visibility", content: { history_visibility: "world_readable" } },
		...["join", "invite"].map(membership => ({ type: "m.room.member", state_key: "@extra:example.invalid", content: { membership } }))]) {
		expect(() => verifyRoomState([...state, item], userId, peer)).toThrow();
	}
});
