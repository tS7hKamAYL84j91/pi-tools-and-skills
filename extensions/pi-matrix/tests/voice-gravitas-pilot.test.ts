import { bindPiVoice } from "../../pi-voice/lib/session.js";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createClient } from "matrix-js-sdk";
import { afterEach, expect, it, vi } from "vitest";
import { GRAVITAS_PILOT_MODEL, registerGravitasVoicePilot } from "../voice-gravitas-pilot.js";
import { createUnixTrustedLocalBroker, getUnixTrustedLocalTarget, hasPrivateVoiceLeaseSocket } from "../voice-lease-client.js";
import { msc4195MediaPeer } from "../voice-ring.js";
import { prepareOwnedLocalMatrixVoice } from "../voice-owned-sdk.js";
import { hasMatrixVoiceDeviceReservation, registerMatrixVoice } from "../voice-runtime.js";

vi.mock("../voice-lease-client.js", () => ({ createUnixTrustedLocalBroker: vi.fn(), getUnixTrustedLocalTarget: vi.fn(), hasPrivateVoiceLeaseSocket: vi.fn() }));
vi.mock("../voice-owned-sdk.js", () => ({ prepareOwnedLocalMatrixVoice: vi.fn() }));
vi.mock("../voice-runtime.js", () => ({ registerMatrixVoice: vi.fn(), hasMatrixVoiceDeviceReservation: vi.fn() }));

type LaunchOptions = Parameters<typeof registerGravitasVoicePilot>[1];
const options: LaunchOptions = {
	bindVoice: bindPiVoice,
	enabled: true, role: "gravitas", workspace: "/fixture/gravitas",
	homeserver: "https://matrix.example.invalid/", botMxid: "@voice:example.invalid", voiceDeviceId: "VOICE",
	operatorMxid: "@jim:example.invalid", roomId: "!private:example.invalid",
	sfuUrl: "wss://sfu.example.invalid/", leaseSocket: "/tmp/owner-only/lease.sock",
	child: { python: "/fixture/venv/bin/python", participant: "/fixture/participant.py", asr: "/fixture/asr", voice: "/fixture/voice.onnx" },
	readAuthorization: vi.fn(),
};

function fixture(overrides: Partial<LaunchOptions> = {}) {
	const issue = vi.fn().mockResolvedValue({ leave: vi.fn() });
	const stopRings = vi.fn();
	const ringReady = vi.fn(() => false);
	const closeSdk = vi.fn();
	const readAuthorization = vi.fn(async () => "fixture-only");
	vi.mocked(createUnixTrustedLocalBroker).mockReturnValue({ issueTrustedLocalGrant: issue });
	const leadMediaPeer = msc4195MediaPeer(options.botMxid, `${options.botMxid}:${options.voiceDeviceId}`) ?? "";
	vi.mocked(getUnixTrustedLocalTarget).mockImplementation(async (_socket, binding) => ({
		sessionId: `fixture-${binding.membershipEventId}`, sfuUrl: options.sfuUrl, sfuRoom: `fixture-${binding.ringEventId}`,
		mediaPeer: binding.mediaPeer, leadMemberId: `${options.botMxid}:${options.voiceDeviceId}`,
		leadMediaPeer, socketIdentity: "fixture:inode",
	}));
	vi.mocked(hasPrivateVoiceLeaseSocket).mockResolvedValue(true);
	vi.mocked(prepareOwnedLocalMatrixVoice).mockResolvedValue({ bootstrap: { getSession: () => undefined, owner: { open: vi.fn() } }, close: closeSdk });
	vi.mocked(registerMatrixVoice).mockReturnValue({ disarm: stopRings, isReady: ringReady });
	const registered = registerGravitasVoicePilot({ on: vi.fn() } as never, { ...options, readAuthorization, ...overrides });
	const runtime = vi.mocked(registerMatrixVoice).mock.calls[0]?.[1];
	const ctx = { cwd: options.workspace, isProjectTrusted: () => true, model: { ...GRAVITAS_PILOT_MODEL } };
	return { issue, stopRings, ringReady, closeSdk, readAuthorization, registered, runtime, ctx,
		prepare: (value = ctx) => runtime?.prepareSession?.(value as unknown as ExtensionContext, new AbortController().signal) };
}

afterEach(() => vi.resetAllMocks());

it("does not register the voice launcher without explicit one-role activation", () => {
	const f = fixture({ enabled: false });
	expect(f.registered).toBeUndefined();
	expect(registerMatrixVoice).not.toHaveBeenCalled();
	expect(f.readAuthorization).not.toHaveBeenCalled();
});

it("denies the wrong workspace, untrusted project, or different model before custody/SDK", async () => {
	const f = fixture();
	for (const ctx of [{ ...f.ctx, cwd: "/fixture/other" }, { ...f.ctx, isProjectTrusted: () => false },
		{ ...f.ctx, model: { ...f.ctx.model, id: "other-model" } }]) {
		expect(await f.prepare(ctx)).toBe(false);
	}
	expect(hasPrivateVoiceLeaseSocket).not.toHaveBeenCalled();
	expect(f.readAuthorization).not.toHaveBeenCalled();
	expect(prepareOwnedLocalMatrixVoice).not.toHaveBeenCalled();
});

it("requires a private socket before requesting owner authorization", async () => {
	const f = fixture();
	vi.mocked(hasPrivateVoiceLeaseSocket).mockResolvedValue(false);
	expect(await f.prepare()).toBe(false);
	expect(f.readAuthorization).not.toHaveBeenCalled();
	expect(prepareOwnedLocalMatrixVoice).not.toHaveBeenCalled();
});

it("pins each call's independent target, fixed non-secret child argv, and stops voice before closing its owned SDK", async () => {
	const f = fixture();
	expect(await f.prepare()).toBe(true);
	const prepared = vi.mocked(prepareOwnedLocalMatrixVoice).mock.calls[0]?.[0];
	if (!prepared) throw new Error("fixture startup missing");
	expect(prepared.policy.trustedLocalSfu).toMatchObject({ peerIdentity: "msc4195" });
	expect(prepared.policy.trustedSenders).toEqual([options.operatorMxid]);
	expect(prepared.policy).not.toHaveProperty("operatorDeviceId");
	expect(prepared.launch).toEqual({ executable: options.child.python,
		args: ["-B", options.child.participant, "--asr", options.child.asr, "--voice", options.child.voice, "--url", options.sfuUrl],
		env: { OPENBLAS_NUM_THREADS: "1", OMP_NUM_THREADS: "1" } });
	const binding = { roomId: options.roomId, senderMxid: options.operatorMxid, ringEventId: "$ring", membershipEventId: "$member",
		slotId: "m.call#ROOM" as const, mediaPeer: "fixture-peer" };
	f.ctx.model.id = "unapproved";
	await expect(prepared.broker.issueTrustedLocalGrant(binding, new AbortController().signal)).resolves.toBeUndefined();
	expect(f.issue).not.toHaveBeenCalled();
	f.ctx.model.id = GRAVITAS_PILOT_MODEL.id;
	const signal = new AbortController().signal;
	const first = await prepared.broker.issueTrustedLocalGrant(binding, signal);
	expect(first?.target?.sfuRoom).toBe("fixture-$ring");
	expect(createUnixTrustedLocalBroker).toHaveBeenLastCalledWith(options.leaseSocket, first?.target);
	await first?.leave(true);
	const second = await prepared.broker.issueTrustedLocalGrant({ ...binding, ringEventId: "$ring2", membershipEventId: "$member2" }, signal);
	expect(second?.target?.sfuRoom).toBe("fixture-$ring2");
	expect(f.issue).toHaveBeenCalledTimes(2);
	await second?.leave(true);
	await expect(f.registered?.closeAfterBrokerDrain()).resolves.toBe(true);
	expect(f.stopRings).toHaveBeenCalledOnce();
	expect(f.closeSdk).toHaveBeenCalledOnce();
	expect(f.stopRings.mock.invocationCallOrder[0]).toBeLessThan(f.closeSdk.mock.invocationCallOrder[0] ?? 0);
});

it("reports only boolean readiness and never closes with a pending or unconfirmed lead leave", async () => {
	const f = fixture();
	expect(f.registered?.status()).toEqual({ ready: false, disarmed: false, safeToClose: false });
	expect(await f.prepare()).toBe(true);
	expect(f.registered?.status().ready).toBe(false);
	f.ringReady.mockReturnValue(true);
	expect(f.registered?.status()).toEqual({ ready: true, disarmed: false, safeToClose: false });
	const prepared = vi.mocked(prepareOwnedLocalMatrixVoice).mock.calls[0]?.[0];
	const grant = await prepared?.broker.issueTrustedLocalGrant({ roomId: options.roomId, senderMxid: options.operatorMxid,
		ringEventId: "$ring", membershipEventId: "$member", slotId: "m.call#ROOM", mediaPeer: "fixture-peer" }, new AbortController().signal);
	expect(grant).toBeDefined();
	await expect(f.registered?.closeAfterBrokerDrain()).resolves.toBe(false);
	expect(f.registered?.status()).toEqual({ ready: false, disarmed: true, safeToClose: false });
	await grant?.leave(false);
	await grant?.leave(true); // A duplicate leave cannot repair an earlier uncertain outcome.
	await expect(f.registered?.closeAfterBrokerDrain()).resolves.toBe(false);
	expect(f.closeSdk).not.toHaveBeenCalled();
});

it("holds safe-close for an unresolved prior reservation on the same SDK device", async () => {
	const f = fixture();
	expect(await f.prepare()).toBe(true);
	vi.mocked(hasMatrixVoiceDeviceReservation).mockReturnValue(true);
	await expect(f.registered?.closeAfterBrokerDrain()).resolves.toBe(false);
	expect(hasMatrixVoiceDeviceReservation).toHaveBeenCalledWith(options.botMxid, options.voiceDeviceId);
	expect(f.registered?.status().safeToClose).toBe(false);
	expect(f.closeSdk).not.toHaveBeenCalled();
});

it("holds safe-close on an unknown consume outcome", async () => {
	const f = fixture();
	expect(await f.prepare()).toBe(true);
	f.issue.mockRejectedValueOnce(new Error("fixture stream failed before acknowledgement"));
	const prepared = vi.mocked(prepareOwnedLocalMatrixVoice).mock.calls[0]?.[0];
	await expect(prepared?.broker.issueTrustedLocalGrant({ roomId: options.roomId, senderMxid: options.operatorMxid,
		ringEventId: "$ring", membershipEventId: "$member", slotId: "m.call#ROOM", mediaPeer: "fixture-peer" }, new AbortController().signal)).rejects.toThrow();
	await expect(f.registered?.closeAfterBrokerDrain()).resolves.toBe(false);
	expect(f.registered?.status()).toEqual({ ready: false, disarmed: true, safeToClose: false });
	expect(f.closeSdk).not.toHaveBeenCalled();
});

it.each(["session_shutdown", "session_start"])("cancels pending SDK identity verification on %s of its Pi session", async (event) => {
	const realRuntime = await vi.importActual<typeof import("../voice-runtime.js")>("../voice-runtime.js");
	const realOwned = await vi.importActual<typeof import("../voice-owned-sdk.js")>("../voice-owned-sdk.js");
	const sdk = createClient({ baseUrl: options.homeserver, userId: options.botMxid, deviceId: options.voiceDeviceId });
	let resolveWhoami!: (identity: { user_id: string; device_id: string }) => void;
	const whoami = vi.spyOn(sdk, "whoami").mockImplementation(() => new Promise((resolve) => { resolveWhoami = resolve; }));
	const startClient = vi.spyOn(sdk, "startClient").mockResolvedValue(undefined);
	const stopClient = vi.spyOn(sdk, "stopClient").mockImplementation(() => {});
	vi.mocked(hasPrivateVoiceLeaseSocket).mockResolvedValue(true);
	vi.mocked(registerMatrixVoice).mockImplementation(realRuntime.registerMatrixVoice);
	vi.mocked(prepareOwnedLocalMatrixVoice).mockImplementation((input) => realOwned.prepareOwnedLocalMatrixVoice(input, () => sdk));
	const on = vi.fn();
	const pilot = registerGravitasVoicePilot({ on } as never, { ...options, readAuthorization: async () => "fixture-only" });
	const fire = async (name: string, cwd: string) => {
		for (const [key, handler] of on.mock.calls) if (name === key) await handler({}, { cwd, isProjectTrusted: () => true, model: GRAVITAS_PILOT_MODEL });
	};
	const pending = fire("session_start", options.workspace);
	await vi.waitFor(() => expect(whoami).toHaveBeenCalledOnce(), { interval: 1 });
	await fire(event, "/fixture/other");
	resolveWhoami({ user_id: options.botMxid, device_id: options.voiceDeviceId });
	await pending;
	expect(startClient).not.toHaveBeenCalled();
	expect(stopClient).toHaveBeenCalledOnce();
	await pilot?.closeAfterBrokerDrain();
});

it("does not start the SDK if disarmed while owner authorization is pending", async () => {
	let finish!: (token: string) => void;
	const readAuthorization = vi.fn(() => new Promise<string>((resolve) => { finish = resolve; }));
	const f = fixture({ readAuthorization });
	const pending = f.prepare();
	await vi.waitFor(() => expect(readAuthorization).toHaveBeenCalledOnce(), { interval: 1 });
	await expect(f.registered?.closeAfterBrokerDrain()).resolves.toBe(false);
	expect(f.registered?.status().safeToClose).toBe(false);
	finish("fixture-only");
	expect(await pending).toBe(false);
	expect(f.registered?.status().safeToClose).toBe(true);
	expect(prepareOwnedLocalMatrixVoice).not.toHaveBeenCalled();
});
