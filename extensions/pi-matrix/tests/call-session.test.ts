import { afterEach, expect, it, vi } from "vitest";
import { createMatrixInstaller } from "../index.js";
import { getChannels } from "../../../lib/message-transport.js";

const fixture = vi.hoisted(() => ({
	start: vi.fn(), stop: vi.fn(), roomId: "private",
}));
vi.mock("../config.js", () => ({
	loadMatrixConfig: () => ({ roomId: fixture.roomId, trustedSenders: ["operator"], ingress: {} }),
	matrixOutboxFor: () => undefined,
}));
vi.mock("../client.js", () => ({
	MatrixBridgeClient: class {
		start = fixture.start;
		stop = fixture.stop;
		isConnected() { return true; }
	},
}));
vi.mock("../js-sdk-adapter.js", () => ({ MatrixJsSdkAdapter: class {} }));
vi.mock("../sync-state.js", () => ({ FileSyncStateStore: class {} }));
afterEach(() => { vi.useRealTimers(); vi.clearAllMocks(); fixture.roomId = "private"; });
function setup() {
	fixture.start.mockResolvedValue(undefined);
	fixture.stop.mockResolvedValue(undefined);
	const install = createMatrixInstaller(undefined, undefined, ctx => ctx.cwd === "/workspace");
	return async () => {
		const events = new Map();
		install({ on: (name: string, handler: unknown) => events.set(name, handler), registerCommand() {} } as never);
		await events.get("session_start")({}, { cwd: "/workspace", isProjectTrusted: () => true, ui: { setStatus() {} } });
		return (reason: string) => events.get("session_shutdown")({ reason });
	};
}
it("preserves one client and transport across replacement, never across a changed binding", async () => {
	const start = setup();
	let stop = await start();
	const channel = getChannels().get("matrix");
	expect(channel).toBeDefined();
	for (const reason of ["resume", "fork", "new"]) {
		await stop(reason);
		expect(getChannels().has("matrix")).toBe(false);
		stop = await start();
		expect(getChannels().get("matrix")).toBe(channel);
	}
	expect(fixture.start).toHaveBeenCalledTimes(1);
	expect(fixture.stop).not.toHaveBeenCalled();
	await stop("new");
	fixture.roomId = "changed";
	stop = await start();
	expect(getChannels().get("matrix")).not.toBe(channel);
	expect(fixture.stop).toHaveBeenCalledTimes(1);
	await stop("quit");
	expect(fixture.stop).toHaveBeenCalledTimes(2);
});
it("retires the orphan if replacement never starts", async () => {
	vi.useFakeTimers();
	const stop = await setup()();
	await stop("resume");
	await vi.advanceTimersByTimeAsync(15000);
	expect(fixture.stop).toHaveBeenCalledTimes(1);
	expect(getChannels().has("matrix")).toBe(false);
});
