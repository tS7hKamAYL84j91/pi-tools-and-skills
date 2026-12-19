import { createClient } from "matrix-js-sdk";
import { expect, it, vi } from "vitest";
import { prepareOwnedLocalMatrixVoice } from "../voice-owned-sdk.js";

const bot = "@bot:example.invalid";
const jim = "@jim:example.invalid";
const options = {
	enabled: true,
	owner: { open: vi.fn() },
	policy: { botMxid: bot, operatorMxid: jim, operatorDeviceId: "PHONE", roomId: "!private:example.invalid", trustedSenders: [jim],
		trustedLocalSfu: { sfuUrl: "wss://sfu.example.invalid/", sfuRoom: "fixture-room" } },
	device: { homeserver: "https://matrix.example.invalid/", deviceId: "VOICE", accessToken: "fixture-only" },
	broker: { issueTrustedLocalGrant: vi.fn() },
	launch: { executable: "/fixture/child", args: [] },
};

function sdkFixture(identity: { user_id: string; device_id?: string }) {
	const order: string[] = [];
	const sdk = createClient({ baseUrl: options.device.homeserver, userId: bot, deviceId: options.device.deviceId });
	const whoami = vi.spyOn(sdk, "whoami").mockImplementation(async () => { order.push("whoami"); return identity; });
	const start = vi.spyOn(sdk, "startClient").mockImplementation(async () => { order.push("sync"); });
	const stop = vi.spyOn(sdk, "stopClient").mockImplementation(() => { order.push("stop"); });
	return { sdk, whoami, start, stop, order, create: vi.fn(() => sdk) };
}

it("verifies account and device before starting a separate call SDK, and can close only that SDK", async () => {
	const f = sdkFixture({ user_id: bot, device_id: "VOICE" });
	const prepared = await prepareOwnedLocalMatrixVoice(options, f.create);
	if (!prepared) throw new Error("fixture SDK did not start");
	expect(f.order).toEqual(["whoami", "sync"]);
	expect(f.create).toHaveBeenCalledWith(expect.objectContaining({ userId: bot, deviceId: "VOICE", baseUrl: options.device.homeserver }));
	expect(f.start).toHaveBeenCalledExactlyOnceWith({ initialSyncLimit: 1, lazyLoadMembers: false });
	expect(prepared.bootstrap.getSession("/disposable")?.client).toBe(f.sdk);
	prepared.close();
	prepared.close();
	expect(f.stop).toHaveBeenCalledOnce();
	expect(prepared.bootstrap.getSession("/disposable")).toBeUndefined();
});

it("does not change the validated identity when launcher options mutate during whoami", async () => {
	const f = sdkFixture({ user_id: bot, device_id: "VOICE" });
	let finish!: (identity: { user_id: string; device_id: string }) => void;
	f.whoami.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
	const input = { ...options, device: { ...options.device } };
	const pending = prepareOwnedLocalMatrixVoice(input, f.create);
	expect(f.create).toHaveBeenCalledWith(expect.objectContaining({ deviceId: "VOICE" }));
	input.device.deviceId = "OTHER";
	finish({ user_id: bot, device_id: "OTHER" });
	await expect(pending).resolves.toBeUndefined();
	expect(f.start).not.toHaveBeenCalled();
	expect(f.stop).toHaveBeenCalledOnce();
});

it("retains the authorized handset, room/pin and launch snapshot after preparation", async () => {
	const f = sdkFixture({ user_id: bot, device_id: "VOICE" });
	const input = { ...options,
		policy: { ...options.policy, trustedSenders: [jim], trustedLocalSfu: { ...options.policy.trustedLocalSfu } },
		launch: { executable: "/fixture/child", args: ["child.py"], env: { LANG: "C" } } };
	const prepared = await prepareOwnedLocalMatrixVoice(input, f.create);
	if (!prepared) throw new Error("fixture SDK did not start");
	input.policy.operatorDeviceId = "OTHER";
	input.policy.trustedLocalSfu.sfuRoom = "other-room";
	input.policy.trustedSenders.push("@other:example.invalid");
	input.launch.args.push("--wrong");
	input.launch.env.LANG = "other";
	expect(prepared.bootstrap.getSession("/disposable")).toMatchObject({
		policy: { operatorDeviceId: "PHONE", trustedSenders: [jim], trustedLocalSfu: { sfuRoom: "fixture-room" } },
		launch: { args: ["child.py"], env: { LANG: "C" } },
	});
	prepared.close();
});

it.each([{ user_id: jim, device_id: "VOICE" }, { user_id: bot, device_id: "TEXT" }, { user_id: bot }])("does not sync as a wrong or unknown account/device %j", async (identity) => {
	const f = sdkFixture(identity);
	await expect(prepareOwnedLocalMatrixVoice(options, f.create)).resolves.toBeUndefined();
	expect(f.order).toEqual(["whoami", "stop"]);
});

it("cannot start without opt-in, a broker and secure pins", async () => {
	const create = vi.fn();
	for (const unusable of [
		{ ...options, enabled: false },
		{ ...options, broker: undefined },
		{ ...options, policy: { ...options.policy, operatorDeviceId: undefined } },
		{ ...options, device: { ...options.device, homeserver: "http://matrix.example.invalid" } },
	]) await expect(prepareOwnedLocalMatrixVoice(unusable as typeof options, create)).resolves.toBeUndefined();
	expect(create).not.toHaveBeenCalled();
});
