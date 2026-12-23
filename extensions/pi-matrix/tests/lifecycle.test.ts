/** Matrix startup-failure resource cleanup regression tests. */

import { beforeEach, describe, expect, it, vi } from "vitest";

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const mocks = vi.hoisted(() => {
	const instances: Array<{
		start: ReturnType<typeof vi.fn>;
		stop: ReturnType<typeof vi.fn>;
		isConnected: ReturnType<typeof vi.fn>;
		connected: boolean;
		onInbound?: (msg: unknown) => void;
		onConnectionChange?: (connected: boolean) => void;
	}> = [];
	return {
		instances,
		registerChannel: vi.fn(),
		unregisterChannel: vi.fn(),
		loadMatrixConfig: vi.fn(),
		startError: undefined as Error | undefined,
		startBlocker: undefined as Promise<void> | undefined,
	};
});

vi.mock(import("../config.js"), async (importOriginal) => ({
	...(await importOriginal()),
	loadMatrixConfig: mocks.loadMatrixConfig,
}));

vi.mock("../client.js", () => ({
	MatrixBridgeClient: class {
		connected = true;
		onInbound?: (msg: unknown) => void;
		onConnectionChange?: (connected: boolean) => void;
		start = vi.fn(async (onInbound?: (msg: unknown) => void, _notify?: unknown, onConnectionChange?: (connected: boolean) => void) => {
			this.onInbound = onInbound;
			this.onConnectionChange = onConnectionChange;
			const blocker = mocks.startBlocker;
			if (blocker) {
				mocks.startBlocker = undefined;
				await blocker;
			}
			if (mocks.startError) {
				throw mocks.startError;
			}
		});
		stop = vi.fn(async () => {});
		isConnected = vi.fn(() => this.connected);

		constructor() {
			mocks.instances.push(this);
		}
	},
}));

vi.mock("../../../lib/message-transport.js", () => ({
	registerChannel: mocks.registerChannel,
	unregisterChannel: mocks.unregisterChannel,
	notifyChannel: vi.fn(),
}));

import matrixExtension from "../index.js";

interface HandlerApi {
	handlers: Map<string, Array<(...args: unknown[]) => Promise<unknown>>>;
}

function createApi(): HandlerApi & ExtensionAPI {
	const handlers = new Map<string, Array<(...args: unknown[]) => Promise<unknown>>>();
	return {
		handlers,
		on(event: string, handler: unknown) {
		const registered = handlers.get(event) ?? [];
		registered.push(handler as (...args: unknown[]) => Promise<unknown>);
		handlers.set(event, registered);
		},
		registerCommand: vi.fn(),
	} as unknown as HandlerApi & ExtensionAPI;
}

function createContext(trusted = true) {
	return {
		cwd: "/tmp/project",
		isProjectTrusted: () => trusted,
		hasUI: true,
		mode: "tui",
		ui: {
			notify: vi.fn(),
			setStatus: vi.fn(),
		},
	};
}

async function emit(api: HandlerApi, event: string, ...args: unknown[]): Promise<void> {
	for (const handler of api.handlers.get(event) ?? []) {
		await handler(...args);
	}
}

const MATRIX_CONFIG = {
	homeserver: "https://matrix.example",
	userId: "@bot:example",
	roomId: "!room:example",
	accessToken: "token",
	storagePath: "/tmp/matrix",
	attachmentCachePath: "/tmp/matrix",
	maxAttachmentBytes: 1,
	allowedMimePrefixes: ["text/"],
	channelLabel: "matrix",
	trustedSenders: [],
	allowAnySender: false,
	ingress: {},
};

describe("Matrix lifecycle", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		mocks.instances.length = 0;
		mocks.startError = undefined;
		mocks.startBlocker = undefined;
		mocks.loadMatrixConfig.mockReturnValue(MATRIX_CONFIG);
	});

	it("releases the channel and client when startup fails", async () => {
		const api = createApi();
		matrixExtension(api);
		mocks.startError = new Error("sync failed");

		await emit(api, "session_start", {}, createContext());

		expect(mocks.unregisterChannel).toHaveBeenCalledWith("matrix");
		expect(mocks.instances).toHaveLength(1);
		expect(mocks.instances[0]?.stop).toHaveBeenCalledTimes(1);
	});

	it("stops the previous client when a replaced session re-emits session_start", async () => {
		const api = createApi();
		matrixExtension(api);

		await emit(api, "session_start", {}, createContext());
		await emit(api, "session_start", { reason: "resume" }, createContext());

		expect(mocks.instances).toHaveLength(2);
		expect(mocks.instances[0]?.stop).toHaveBeenCalledTimes(1);
		expect(mocks.instances[1]?.start).toHaveBeenCalledTimes(1);
		expect(mocks.registerChannel).toHaveBeenCalledTimes(2);
	});

	it("derives outbound staging only for trusted starts, while untrusted text stays enabled", async () => {
		const api = createApi();
		matrixExtension(api);
		const configured = { ...MATRIX_CONFIG, trustedSenders: ["@human:example"], outbox: undefined as unknown };
		mocks.loadMatrixConfig.mockReturnValue(configured);

		await emit(api, "session_start", {}, createContext(true));
		expect(configured.outbox).toEqual({
			recipient: "@human:example",
			directory: expect.stringContaining("/matrix-outbox/"),
		});
		await emit(api, "session_start", {}, createContext(false));
		expect(configured.outbox).toBeUndefined();
		expect(mocks.registerChannel).toHaveBeenCalledTimes(2);
	});

	it("warns when allowAnySender is enabled", async () => {
		const api = createApi();
		matrixExtension(api);
		mocks.loadMatrixConfig.mockReturnValue({ ...MATRIX_CONFIG, allowAnySender: true });

		const context = createContext();
		await emit(api, "session_start", {}, context);

		expect(context.ui.notify).toHaveBeenCalledWith(
			expect.stringContaining("allowAnySender is enabled"),
			"warning",
		);
	});

	it("handles session_shutdown while startup is pending without crashing or leaking the client", async () => {
		const api = createApi();
		matrixExtension(api);
		let releaseStart!: () => void;
		mocks.startBlocker = new Promise<void>((resolve) => {
			releaseStart = resolve;
		});

		const starting = emit(api, "session_start", {}, createContext());
		await vi.waitFor(() => expect(mocks.instances).toHaveLength(1), { interval: 1 });
		await emit(api, "session_shutdown", {});
		releaseStart();
		await expect(starting).resolves.toBeUndefined();

		expect(mocks.unregisterChannel).toHaveBeenCalledWith("matrix");
		expect(mocks.instances[0]?.stop).toHaveBeenCalled();
	});

	it("does not let a superseded session_start clobber a newer session", async () => {
		const api = createApi();
		matrixExtension(api);
		let releaseFirst!: () => void;
		mocks.startBlocker = new Promise<void>((resolve) => {
			releaseFirst = resolve;
		});

		const firstStart = emit(api, "session_start", {}, createContext());
		await vi.waitFor(() => expect(mocks.instances).toHaveLength(1), { interval: 1 });
		await emit(api, "session_start", { reason: "reload" }, createContext());
		expect(mocks.instances).toHaveLength(2);

		releaseFirst();
		await expect(firstStart).resolves.toBeUndefined();
		expect(mocks.instances[0]?.stop).toHaveBeenCalled();
		expect(mocks.instances[1]?.stop).not.toHaveBeenCalled();
		expect(mocks.unregisterChannel).toHaveBeenCalledTimes(1);
	});

	it("updates the status bar on disconnect/reconnect and clears unread count on drain", async () => {
		const api = createApi();
		matrixExtension(api);
		const context = createContext();
		await emit(api, "session_start", {}, context);

		const instance = mocks.instances[0];
		const registeredTransport = mocks.registerChannel.mock.calls[0]?.[1] as { receive: (id: string) => unknown[] };
		instance?.onInbound?.({
			roomId: "!room:example",
			senderMxid: "@jim:example",
			body: "hello",
			eventId: "$e1",
			timestampMs: Date.now(),
		});
		expect(context.ui.setStatus).toHaveBeenLastCalledWith("pi-matrix", "pi-matrix: connected msg:1");

		registeredTransport.receive("agent");
		expect(context.ui.setStatus).toHaveBeenLastCalledWith("pi-matrix", "pi-matrix: connected");

		if (instance) instance.connected = false;
		instance?.onConnectionChange?.(false);
		expect(context.ui.setStatus).toHaveBeenLastCalledWith("pi-matrix", "pi-matrix: disconnected");

		if (instance) instance.connected = true;
		instance?.onConnectionChange?.(true);
		expect(context.ui.setStatus).toHaveBeenLastCalledWith("pi-matrix", "pi-matrix: connected");
	});

	it("injects the message-channel prompt section and serves /matrix diagnostics", async () => {
		const api = createApi();
		matrixExtension(api);
		const context = createContext();
		await emit(api, "session_start", {}, context);

		const sections: Record<string, string> = {};
		await emit(api, "before_agent_start", { systemPromptOptions: { sections } });
		expect(sections["message-channel"]).toContain('via "matrix"');

		const command = (api.registerCommand as ReturnType<typeof vi.fn>).mock.calls[0]?.[1] as {
			handler: (args: string, c: ReturnType<typeof createContext>) => Promise<void>;
		};
		await command.handler("", context);
		expect(context.ui.notify).toHaveBeenCalledWith(expect.stringContaining("connected"), "info");
	});
});
