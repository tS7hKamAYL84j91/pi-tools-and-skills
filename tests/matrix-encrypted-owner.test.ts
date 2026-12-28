import { Writable } from "node:stream";
import { beforeEach, expect, it, vi } from "vitest";
import { sendEncryptedLogin, type EncryptedLoginBinding } from "../extensions/pi-matrix/encrypted-owner.ts";

const run = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", () => ({ execFileSync: run }));
const pin: EncryptedLoginBinding = {
	wrapper: "/fixture/coas-secrets", alias: "fixture-a", userId: "@device:offline.invalid", deviceId: "TEST",
	wrapperEnv: { COAS_SECRET_BACKEND: "keyring", COAS_SECRETS_NAMESPACE: "fixture", HOME: "/fixture/home",
		XDG_RUNTIME_DIR: "/fixture/run", DBUS_SESSION_BUS_ADDRESS: "unix:path=/fixture/run/bus", EXTRA: "must-not-pass" },
};
const key = Buffer.alloc(32, 7).toString("base64");
const token = "fixture-only";
function sink() {
	const frames: Buffer[] = [];
	const stdin = new Writable({ write(chunk, _encoding, done) { frames.push(Buffer.from(chunk)); done(); } });
	return { stdin, frames };
}
beforeEach(() => { run.mockReset(); });

it("resolves isolated device references on every start; only the private pipe receives values", async () => {
	for (const alias of ["fixture-a", "fixture-b", "fixture-a"]) {
		run.mockReturnValueOnce(Buffer.from(key + "\n")).mockReturnValueOnce(Buffer.from(token));
		const { stdin, frames } = sink();
		await sendEncryptedLogin({ ...pin, alias }, stdin);
		expect(stdin.writableFinished).toBe(true);
		expect(frames).toHaveLength(1);
		const frame = JSON.parse(frames[0]!.toString());
		expect(frame.userId === pin.userId && frame.deviceId === pin.deviceId && frame.accessToken === token &&
			Buffer.from(frame.storageKey).toString("base64") === key).toBe(true);
		expect(run.mock.calls.slice(-2).map(c => c[1])).toEqual([["get", `matrix-storage-key-${alias}`], ["get", `matrix-token-${alias}`]]);
	}
	expect(run).toHaveBeenCalledTimes(6);
	for (const [bin, args, opts] of run.mock.calls) {
		expect(bin).toBe(pin.wrapper);
		expect(opts.stdio).toEqual(["ignore", "pipe", "ignore"]);
		expect(opts.env).not.toHaveProperty("EXTRA");
		expect(opts.env.PATH).toBe("/usr/bin:/bin");
		expect([key,token].some(value => JSON.stringify([args,opts]).includes(value))).toBe(false);
	}
});

it.each(["missing", "locked", "timeout", "short", "noncanonical", "multiline", "crlf", "token-missing", "token-invalid"])("%s: no delivery, no fallback, no diagnostic leakage", async mode => {
	const fail = () => { throw Error(`wrapper details ${key} ${token}`); };
	if (mode.startsWith("token-")) {
		run.mockReturnValueOnce(Buffer.from(key));
		if (mode === "token-missing") run.mockImplementationOnce(fail);
		else run.mockReturnValueOnce(Buffer.from(token + "\nextra"));
	} else if (mode === "short") run.mockReturnValueOnce(Buffer.from(Buffer.alloc(31).toString("base64")));
	else if (mode === "noncanonical") run.mockReturnValueOnce(Buffer.from(key.slice(0,-1)));
	else if (mode === "multiline") run.mockReturnValueOnce(Buffer.from(key + "\n\n"));
	else if (mode === "crlf") run.mockReturnValueOnce(Buffer.from(key + "\r\n"));
	else run.mockImplementationOnce(fail);
	const { stdin, frames } = sink();
	await expect(sendEncryptedLogin(pin, stdin)).rejects.toThrow(/^Encrypted Matrix login unavailable; refusing startup$/);
	expect(stdin.destroyed).toBe(true);
	expect(frames).toHaveLength(0);
	expect(run).toHaveBeenCalledTimes(mode.startsWith("token-") ? 2 : 1);
});

it.each([{ alias: "--bad" }, { wrapper: "coas-secrets" }, { deviceId: "" },
	{ wrapperEnv: { ...pin.wrapperEnv, COAS_SECRET_BACKEND: "auto" } },
	{ wrapperEnv: { ...pin.wrapperEnv, DBUS_SESSION_BUS_ADDRESS: "autolaunch:" } }])("invalid binding fails before any lookup", async change => {
	const { stdin, frames } = sink();
	await expect(sendEncryptedLogin({ ...pin, ...change }, stdin)).rejects.toThrow(/refusing startup/);
	expect(run).not.toHaveBeenCalled();
	expect(frames).toHaveLength(0);
});
