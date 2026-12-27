import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { SyncState } from "matrix-js-sdk";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { installMatrixVoiceOwner } from "../voice-app/matrix-owner.ts";

const { prepare, attach, close, detach } = vi.hoisted(() => ({ prepare: vi.fn(), attach: vi.fn(), close: vi.fn(), detach: vi.fn() }));
vi.mock("node:timers/promises", () => ({ setTimeout: (ms: number) => new Promise(resolve => setTimeout(resolve, ms)) }));
vi.mock("../extensions/pi-matrix/voice-owned-sdk.ts", () => ({ prepareOwnedLocalMatrixVoice: prepare }));
vi.mock("../extensions/pi-matrix/voice-lease-client.ts", () => ({ hasPrivateVoiceLeaseSocket: async () => true }));
vi.mock("../extensions/pi-matrix/voice-pipeline.ts", () => ({ attachMatrixPipeline: attach }));

beforeEach(() => {
	vi.useFakeTimers();
	vi.clearAllMocks();
	attach.mockReturnValue({ close: detach, isReady: () => true });
});
afterEach(() => vi.useRealTimers());

function fixture(autoListen = true, pinned = true) {
	const controller = new AbortController();
	const model = { provider: "openai", api: "openai-responses", id: "fixture", baseUrl: "https://example.invalid", requestUrl: "https://example.invalid/responses" };
	const confirm = vi.fn(), readApiKey = vi.fn(), readAuthorization = vi.fn(async () => "offline");
	const ctx = { mode: "tui", hasUI: true, model, cwd: "/fixture", isProjectTrusted: () => true, isIdle: () => true,
		hasPendingMessages: () => false, sessionManager: { getSessionId: () => "session" }, ui: { confirm, notify: vi.fn() } };
	const startup: Array<() => void> = [];
	let command!: (args: string) => Promise<void>;
	const pi = { on(name: string, fn: (event: unknown, context: typeof ctx) => void) {
		if (name === "session_start") startup.push(() => fn({}, ctx));
	}, registerCommand(_name: string, spec: { handler(args: string, ctx: ExtensionContext): Promise<void> }) {
		command = args => spec.handler(args, ctx as unknown as ExtensionContext);
	} } as unknown as ExtensionAPI;
	const client = { getRoom: () => ({}), getSyncState: () => SyncState.Syncing, getSyncStateData: () => ({ catchingUp: false }) };
	prepare.mockImplementation(async ({ policy }) => ({ close, bootstrap: { getSession: () => ({ client, policy }) } }));
	const pins = { sessionId: "session", roomId: "!room:example.invalid", operatorMxid: "@caller:example.invalid" };
	const admission = { signal: controller.signal, current: () => true };
	const brokerDrained = vi.fn(async () => true);
	const owner = installMatrixVoiceOwner(pi, { ...pins, workspace: ctx.cwd, autoListen, model: pinned ? model : undefined,
		authenticatedSpeech: { ...pins, policy: "matrix-jim-v1" }, homeserver: "https://example.invalid", botMxid: "@bot:example.invalid",
		voiceDeviceId: "device", sfuUrl: "wss://sfu.invalid", leaseSocket: "/fixture/lease", admission, readAuthorization,
		participant: { node: "/fixture/node", script: "/fixture/media.ts" }, brokerDrained,
		liveProvider: { node: "/fixture/node", script: "/fixture/live.ts", readApiKey } });
	return { start: () => startup.forEach(fn => fn()), command, owner, ctx, client, admission, brokerDrained, confirm, readAuthorization, readApiKey, controller };
}

test("only explicit pinned live consent and current admission allow automatic custody", async () => {
	const manual = fixture(false); manual.start();
	await vi.advanceTimersByTimeAsync(6000);
	expect(manual.readAuthorization).not.toHaveBeenCalled();
	expect(() => fixture(true, false)).toThrow(/pinned/);
	const f = fixture();
	f.admission.current = () => false;
	f.start();
	await vi.advanceTimersByTimeAsync(6000);
	expect(f.readAuthorization).not.toHaveBeenCalled();
});

test("one listener across duplicate startup, competing owners and transient SDK reconnect; no provider before ring", async () => {
	const other = fixture(), f = fixture();
	f.start(); f.start(); other.start();
	await vi.advanceTimersByTimeAsync(6000);
	expect(f.owner.status().ready).toBe(true);
	expect(f.confirm).not.toHaveBeenCalled();
	expect(other.readAuthorization).not.toHaveBeenCalled();
	f.client.getSyncState = () => SyncState.Reconnecting;
	await vi.advanceTimersByTimeAsync(15000);
	f.client.getSyncState = () => SyncState.Syncing;
	await vi.advanceTimersByTimeAsync(20000);
	expect(prepare).toHaveBeenCalledTimes(1);
	expect(attach).toHaveBeenCalledTimes(1);
	expect(f.readApiKey).not.toHaveBeenCalled();
	f.client.getSyncState = () => SyncState.Reconnecting;
	await vi.advanceTimersByTimeAsync(32000);
	expect(detach).toHaveBeenCalledTimes(1);
	expect(close).toHaveBeenCalledTimes(1);
	expect(f.owner.status().armed).toBe(false);
});

test("bounded startup retries; stop cancels queued work and future session starts", async () => {
	const f = fixture();
	f.readAuthorization.mockRejectedValue(new Error("offline"));
	f.start();
	await vi.advanceTimersByTimeAsync(60000);
	expect(f.readAuthorization).toHaveBeenCalledTimes(3);
	const g = fixture();
	g.readAuthorization.mockRejectedValue(new Error("offline"));
	g.start();
	await vi.advanceTimersByTimeAsync(10);
	await g.command("stop"); g.start();
	await vi.advanceTimersByTimeAsync(60000);
	expect(g.readAuthorization).toHaveBeenCalledTimes(1);
});

test("stop fences a late authorization result and never retries", async () => {
	const f = fixture();
	let resolve!: (value: string) => void;
	f.readAuthorization.mockReturnValue(new Promise<string>(done => { resolve = done; }));
	f.start();
	await vi.advanceTimersByTimeAsync(1);
	await f.command("stop");
	resolve("offline");
	await vi.advanceTimersByTimeAsync(6000);
	expect(f.readAuthorization).toHaveBeenCalledTimes(1);
	expect(prepare).not.toHaveBeenCalled();
	expect(f.owner.status().safeToClose).toBe(true);
});

test("observed trust loss during custody retires retries even if trust returns", async () => {
	const f = fixture();
	f.readAuthorization.mockImplementationOnce(async () => {
		f.ctx.isProjectTrusted = () => false;
		return "offline";
	});
	f.start();
	await vi.advanceTimersByTimeAsync(1);
	f.ctx.isProjectTrusted = () => true;
	await vi.advanceTimersByTimeAsync(6000);
	expect(f.readAuthorization).toHaveBeenCalledTimes(1);
	expect(prepare).not.toHaveBeenCalled();
});

test("stop retains ownership through delayed drain, then releases without manual unload", async () => {
	const f = fixture(); f.start();
	await vi.advanceTimersByTimeAsync(10);
	f.brokerDrained.mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce(false);
	await f.command("stop");
	expect(close).not.toHaveBeenCalled();
	expect(f.owner.status().sdkOwned).toBe(true);
	await vi.advanceTimersByTimeAsync(1100);
	expect(close).not.toHaveBeenCalled();
	await vi.advanceTimersByTimeAsync(1000);
	expect(close).toHaveBeenCalledTimes(1);
	f.start();
	await vi.advanceTimersByTimeAsync(6000);
	expect(attach).toHaveBeenCalledTimes(1);
});

test("stalled drain times out without overlapping probes or releasing ownership", async () => {
	const f = fixture(); f.start();
	await vi.advanceTimersByTimeAsync(10);
	let resolve!: (value: boolean) => void;
	f.brokerDrained.mockReturnValueOnce(new Promise<boolean>(done => { resolve = done; }));
	const unloading = f.owner.unload();
	await vi.advanceTimersByTimeAsync(3100);
	expect(await unloading).toBe(false);
	expect(f.brokerDrained).toHaveBeenCalledTimes(1);
	expect(f.owner.status().sdkOwned).toBe(true);
	expect(close).not.toHaveBeenCalled();
	const retry = f.owner.unload();
	resolve(true);
	expect(await retry).toBe(true);
	expect(f.brokerDrained).toHaveBeenCalledTimes(1);
});

test.each(["trust", "route", "admission"])("loss of %s retires the listener", async loss => {
	const f = fixture(); f.start();
	await vi.advanceTimersByTimeAsync(10);
	expect(f.owner.status().armed).toBe(true);
	if (loss === "trust") f.ctx.isProjectTrusted = () => false;
	if (loss === "route") f.ctx.model.id = "other";
	if (loss === "admission") f.controller.abort();
	await vi.advanceTimersByTimeAsync(1100);
	expect(detach).toHaveBeenCalledTimes(1);
	expect(close).toHaveBeenCalledTimes(1);
	expect(f.owner.status().sdkOwned).toBe(false);
});
