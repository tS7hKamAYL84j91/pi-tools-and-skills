/** KISS boost lease tests: exercise the production extension via fake API/context. */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createBoostExtension } from "../../extensions/pi-boost/index.js";
import {
	BOOST_LEASE_TTL_MS,
	queueSaveBoostSetting,
	resolveMaxYields,
} from "../../extensions/pi-boost/boost-settings.js";

const BASELINE = { provider: "ollama", id: "glm-5.2:cloud", input: ["text"] };
const BOOST_MODEL = {
	provider: "ollama",
	id: "glm-5.3:cloud",
	input: ["text"],
};
const FRAME_PREFIX = "Challenge prior assumptions";

type Handler = (event: unknown, ctx: unknown) => Promise<void>;
type CommandHandler = (args: string, ctx: unknown) => Promise<void>;

type NotifyMock = ReturnType<typeof vi.fn> & {
	mock: { calls: Array<[string, string]> };
};

function lastNotify(ctx: unknown): string {
	const calls = (ctx as { ui: { notify: NotifyMock } }).ui.notify.mock.calls;
	const last = calls.at(-1);
	return last ? String(last[0]) : "";
}

function createFakeContext(overrides: Record<string, unknown> = {}) {
	return {
		cwd: "/tmp/test",
		hasUI: true,
		mode: "tui",
		model: { ...BASELINE },
		modelRegistry: {
			getAvailable: () => [
				{ ...BASELINE },
				{ ...BOOST_MODEL },
				{ provider: "ollama", id: "gpt-oss:20b", input: ["text"] },
			],
		},
		isIdle: () => true,
		hasPendingMessages: () => false,
		ui: {
			notify: vi.fn(),
			setStatus: vi.fn(),
			custom: vi.fn(async () => undefined),
		},
		...overrides,
	};
}

function createProblemContext() {
	return createFakeContext({
		sessionManager: {
			getBranch: () => [{ type: "message", message: { role: "user", content: "existing problem" } }],
		},
	});
}

function createFakePi() {
	const handlers = new Map<string, Handler>();
	let command: CommandHandler | undefined;
	type ThinkingLevel = ReturnType<ExtensionAPI["getThinkingLevel"]>;
	let thinking: ThinkingLevel = "medium";
	// The host applies the model's thinking default on every model switch.
	const setModel = vi.fn(async (_model: unknown) => {
		thinking = "low";
		return true;
	});
	const getThinkingLevel = vi.fn(() => thinking);
	const setThinkingLevel = vi.fn((level: ThinkingLevel) => { thinking = level; });
	const sendUserMessage = vi.fn();
	const pi = {
		on: (event: string, handler: Handler) => {
			handlers.set(event, handler);
		},
		registerCommand: (_name: string, cmd: { handler: CommandHandler }) => {
			command = cmd.handler;
		},
		setModel,
		getThinkingLevel,
		setThinkingLevel,
		sendUserMessage,
	};
	return {
		pi: pi as unknown as Parameters<ReturnType<typeof createBoostExtension>>[0],
		setModel,
		getThinkingLevel,
		setThinkingLevel,
		sendUserMessage,
		settled: () => {
			const handler = handlers.get("agent_settled");
			if (!handler) throw new Error("agent_settled not registered");
			return handler;
		},
		shutdown: () => {
			const handler = handlers.get("session_shutdown");
			if (!handler) throw new Error("session_shutdown not registered");
			return handler;
		},
		command: () => {
			if (!command) throw new Error("boost command not registered");
			return command;
		},
	};
}

let home: string;
beforeEach(() => {
	home = mkdtempSync(join(tmpdir(), "pi-boost-test-"));
	vi.stubEnv("HOME", home);
	vi.stubEnv("PI_CODING_AGENT_DIR", join(home, ".pi", "agent"));
});
afterEach(() => {
	vi.unstubAllEnvs();
	rmSync(home, { recursive: true, force: true });
});

function configureThinking(thinkingLevel: unknown) {
	const dir = join(homedir(), ".pi", "agent");
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "settings.json"), JSON.stringify({ boost: { thinkingLevel } }));
}

function deferred<T>() {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((done) => { resolve = done; });
	return { promise, resolve };
}

async function lastStatus(ctx: unknown): Promise<string> {
	const calls = (ctx as { ui: { setStatus: NotifyMock } }).ui.setStatus.mock
		.calls;
	const last = calls.at(-1);
	return last ? String(last[1]) : "";
}

describe("boost in-session model lease", () => {
	it("switches to the first different text model and sends the verbatim prompt by default", async () => {
		const { pi, setModel, sendUserMessage, command } = createFakePi();
		createBoostExtension()(pi);
		const ctx = createFakeContext();

		await command()("debug this error", ctx);

		expect(setModel).toHaveBeenCalledWith(BOOST_MODEL);
		const message = String(sendUserMessage.mock.calls[0]?.[0]);
		expect(message).toBe("debug this error");
		expect(await lastStatus(ctx)).toContain("active");
		expect(await lastStatus(ctx)).toContain("2 left");
	});

	it("restores the baseline when the run settles", async () => {
		const { pi, setModel, settled, command } = createFakePi();
		createBoostExtension()(pi);
		const ctx = createFakeContext();

		await command()("run", ctx);
		await settled()({}, ctx);

		expect(setModel).toHaveBeenLastCalledWith(BASELINE);
		expect(await lastStatus(ctx)).toContain("off");
	});

	it("keeps the boost model through retries and only restores on settle", async () => {
		const { pi, setModel, settled, command } = createFakePi();
		createBoostExtension()(pi);
		const ctx = createFakeContext();

		await command()("run", ctx);
		// A second boost while active is denied; the model is NOT restored early.
		await command()("again", ctx);
		expect(setModel).toHaveBeenCalledTimes(1);
		expect(setModel).toHaveBeenLastCalledWith(BOOST_MODEL);
		await command()("status", ctx);
		expect(lastNotify(ctx)).toContain("1/3 used");

		await settled()({}, ctx);
		expect(setModel).toHaveBeenLastCalledWith(BASELINE);
	});

	it("bounds omitted-prompt boosts by the lease budget and allows reset", async () => {
		const { pi, settled, command } = createFakePi();
		createBoostExtension()(pi);
		const ctx = createProblemContext();

		for (let index = 0; index < 3; index++) {
			await command()("challenge", ctx);
			await settled()({}, ctx);
		}
		await command()("plan", ctx);
		expect(lastNotify(ctx)).toContain("lease exhausted");

		await command()("reset", ctx);
		expect(await lastStatus(ctx)).toContain("3 left");
		await command()("challenge", ctx);
		expect(await lastStatus(ctx)).toContain("active");
	});

	it.each(["new task", "plan new task", "challenge new task"])("renews an unexpired exhausted lease for explicit prompt: %s", async (prompt) => {
		const { pi, settled, sendUserMessage, command } = createFakePi();
		createBoostExtension()(pi);
		const ctx = createProblemContext();
		for (let index = 0; index < 3; index++) {
			await command()("challenge", ctx);
			await settled()({}, ctx);
		}
		expect(await lastStatus(ctx)).toContain("0 left");

		await command()(prompt, ctx);
		expect(sendUserMessage).toHaveBeenCalledTimes(4);
		expect(await lastStatus(ctx)).toContain("active · 2 left");
		await command()("status", ctx);
		expect(lastNotify(ctx)).toContain("1/3 used");
	});

	it("blocks after restore failure and reset retries restore only", async () => {
		const setModel = vi
			.fn<(model: unknown) => Promise<boolean>>()
			.mockResolvedValueOnce(true) // boost switch
			.mockRejectedValueOnce(new Error("restore boom")) // settled restore
			.mockResolvedValueOnce(true); // reset retry
		const { pi, settled, command } = createFakePi();
		(pi as unknown as { setModel: typeof setModel }).setModel = setModel;
		createBoostExtension()(pi);
		const ctx = createFakeContext();

		await command()("run", ctx);
		await settled()({}, ctx);
		expect(await lastStatus(ctx)).toContain("blocked");

		await command()("run again", ctx);
		const blocked = lastNotify(ctx);
		expect(blocked).toContain("blocked");
		await command()("status", ctx);
		expect(lastNotify(ctx)).toContain("1/3 used");

		await command()("reset", ctx);
		expect(setModel).toHaveBeenLastCalledWith(BASELINE);
		expect(await lastStatus(ctx)).not.toContain("blocked");
	});

	it("restores the baseline when the session ends mid-boost", async () => {
		const { pi, setModel, shutdown, command } = createFakePi();
		createBoostExtension()(pi);
		const ctx = createFakeContext();

		await command()("run", ctx);
		expect(setModel).toHaveBeenLastCalledWith(BOOST_MODEL);

		// A reload/new/resume/quit ends the session without an agent_settled.
		await shutdown()({}, ctx);
		expect(setModel).toHaveBeenLastCalledWith(BASELINE);
	});

	it("leaves the lease untouched when a session ends with no boost in flight", async () => {
		const { pi, setModel, shutdown } = createFakePi();
		createBoostExtension()(pi);
		const ctx = createFakeContext();

		await shutdown()({}, ctx);
		expect(setModel).not.toHaveBeenCalled();
	});

	it("denies without consuming a yield when the boost model has no auth", async () => {
		const setModel = vi.fn(async () => false);
		const { pi, command } = createFakePi();
		(pi as unknown as { setModel: typeof setModel }).setModel = setModel;
		createBoostExtension()(pi);
		const ctx = createFakeContext();

		await command()("run", ctx);
		const denied = lastNotify(ctx);
		expect(denied).toContain("no auth configured");
		expect(await lastStatus(ctx)).toContain("3 left");
	});

	it.each(["unavailable", "unauthenticated"])("keeps the previous lease when the new prompt's model is %s", async (failure) => {
		vi.useFakeTimers();
		try {
			const { pi, setModel, settled, command } = createFakePi();
			createBoostExtension()(pi);
			const ctx = createProblemContext();
			for (let index = 0; index < 2; index++) {
				await command()("challenge", ctx);
				await settled()({}, ctx);
			}
			vi.setSystemTime(Date.now() + BOOST_LEASE_TTL_MS - 1);
			if (failure === "unavailable") ctx.modelRegistry.getAvailable = () => [];
			else setModel.mockResolvedValueOnce(false);

			await command()("new task", ctx);
			expect(lastNotify(ctx)).toContain("Boost denied");
			await command()("status", ctx);
			expect(lastNotify(ctx)).toContain("2/3 used");
			vi.setSystemTime(Date.now() + 1);
			await command()("status", ctx);
			expect(lastNotify(ctx)).toContain("expired");
		} finally { vi.useRealTimers(); }
	});

	it("delivers with followUp when the agent is streaming", async () => {
		const { pi, sendUserMessage, command } = createFakePi();
		createBoostExtension()(pi);
		const ctx = createFakeContext({ isIdle: () => false });

		await command()("run", ctx);
		expect(sendUserMessage).toHaveBeenCalledWith(
			expect.stringContaining("run"),
			{ deliverAs: "followUp" },
		);
	});

	it("restarts the TTL and yield budget on each accepted explicit prompt", async () => {
		vi.useFakeTimers();
		try {
			const { pi, settled, command } = createFakePi();
			createBoostExtension()(pi);
			const ctx = createFakeContext();
			await command()("first", ctx);
			await settled()({}, ctx);
			vi.setSystemTime(Date.now() + BOOST_LEASE_TTL_MS - 1);
			await command()("second", ctx);
			await settled()({}, ctx);
			vi.setSystemTime(Date.now() + BOOST_LEASE_TTL_MS - 1);
			await command()("status", ctx);
			expect(lastNotify(ctx)).not.toContain("expired");
			expect(lastNotify(ctx)).toContain("1/3 used");
			vi.setSystemTime(Date.now() + 1);
			await command()("status", ctx);
			expect(lastNotify(ctx)).toContain("expired");
		} finally {
			vi.useRealTimers();
		}
	});

	it("automatically renews an expired lease on the next boost prompt", async () => {
		vi.useFakeTimers();
		try {
			const { pi, settled, command } = createFakePi();
			createBoostExtension()(pi);
			const ctx = createFakeContext();

			await command()("run", ctx);
			await settled()({}, ctx);
			vi.setSystemTime(Date.now() + BOOST_LEASE_TTL_MS);

			await command()("status", ctx);
			expect(lastNotify(ctx)).toContain("next /boost renews");
			expect(await lastStatus(ctx)).toContain("expired");
			await command()("run again", ctx);
			expect(await lastStatus(ctx)).toContain("active");
			expect(await lastStatus(ctx)).toContain("2 left");
			await settled()({}, ctx);
			await command()("run 3", ctx);
			expect(await lastStatus(ctx)).toContain("2 left");
		} finally {
			vi.useRealTimers();
		}
	});

	it("bare /boost opens settings on an expired exhausted lease without consuming a yield", async () => {
		vi.useFakeTimers();
		try {
			const { pi, settled, command } = createFakePi();
			createBoostExtension()(pi);
			const ctx = createProblemContext();
			for (let index = 0; index < 3; index++) {
				await command()("challenge", ctx);
				await settled()({}, ctx);
			}
			vi.setSystemTime(Date.now() + BOOST_LEASE_TTL_MS);
			await command()("", ctx);
			expect(ctx.ui.custom).toHaveBeenCalledOnce();
			expect(await lastStatus(ctx)).toContain("3 left");
			await command()("run", ctx);
			expect(await lastStatus(ctx)).toContain("active");
			expect(await lastStatus(ctx)).toContain("2 left");
		} finally { vi.useRealTimers(); }
	});

	it("does not renew or interrupt an in-flight boost after expiry", async () => {
		vi.useFakeTimers();
		try {
			const { pi, setModel, settled, command } = createFakePi();
			createBoostExtension()(pi);
			const ctx = createFakeContext();

			await command()("run", ctx);
			vi.setSystemTime(Date.now() + BOOST_LEASE_TTL_MS);
			await command()("status", ctx);
			expect(await lastStatus(ctx)).toContain("active");
			await command()("again", ctx);
			expect(lastNotify(ctx)).toContain("already active");
			expect(setModel).toHaveBeenCalledTimes(1);
			await settled()({}, ctx);

			expect(setModel).toHaveBeenLastCalledWith(BASELINE);
			expect(await lastStatus(ctx)).toContain("expired");
		} finally {
			vi.useRealTimers();
		}
	});

	it.each([5, 30])("uses the configured %i-minute expiry for status and renewal", async (minutes) => {
		vi.useFakeTimers();
		try {
			await queueSaveBoostSetting("leaseMinutes", minutes);
			const { pi, settled, command } = createFakePi();
			createBoostExtension()(pi);
			const ctx = createFakeContext();
			await command()("run", ctx);
			await settled()({}, ctx);
			vi.setSystemTime(Date.now() + minutes * 60_000 - 1);
			await command()("status", ctx);
			expect(lastNotify(ctx)).toContain(`lease=${minutes}m`);
			expect(await lastStatus(ctx)).not.toContain("expired");
			vi.setSystemTime(Date.now() + 1);
			await command()("status", ctx);
			expect(await lastStatus(ctx)).toContain("expired");
			await command()("run again", ctx);
			expect(await lastStatus(ctx)).toContain("active");
			expect(await lastStatus(ctx)).toContain("2 left");
		} finally {
			vi.useRealTimers();
			await queueSaveBoostSetting("leaseMinutes", 10);
		}
	});

	it("changing lease length applies to the current lease without interrupting its turn", async () => {
		vi.useFakeTimers();
		try {
			const { pi, setModel, settled, command } = createFakePi();
			createBoostExtension()(pi);
			const ctx = createFakeContext();
			await command()("run", ctx);
			vi.setSystemTime(Date.now() + 6 * 60_000);
			await queueSaveBoostSetting("leaseMinutes", 5);
			await command()("status", ctx);
			expect(await lastStatus(ctx)).toContain("active");
			expect(setModel).toHaveBeenCalledTimes(1);
			await settled()({}, ctx);
			expect(await lastStatus(ctx)).toContain("expired");
			await queueSaveBoostSetting("leaseMinutes", 30);
			await command()("status", ctx);
			expect(await lastStatus(ctx)).toContain("off");
			expect(await lastStatus(ctx)).toContain("2 left");
		} finally {
			vi.useRealTimers();
			await queueSaveBoostSetting("leaseMinutes", 10);
		}
	});

	it("defaults to a 10-minute lease TTL", () => {
		expect(BOOST_LEASE_TTL_MS).toBe(600_000);
	});

	it("keeps a blocked lease blocked even past the TTL", async () => {
		vi.useFakeTimers();
		try {
			const setModel = vi
				.fn<(model: unknown) => Promise<boolean>>()
				.mockResolvedValueOnce(true) // boost switch
				.mockRejectedValueOnce(new Error("restore boom")); // settled restore
			const { pi, settled, command } = createFakePi();
			(pi as unknown as { setModel: typeof setModel }).setModel = setModel;
			createBoostExtension()(pi);
			const ctx = createFakeContext();

			await command()("run", ctx);
			await settled()({}, ctx);
			expect(await lastStatus(ctx)).toContain("blocked");

			vi.setSystemTime(Date.now() + BOOST_LEASE_TTL_MS);
			await command()("run later", ctx);
			const denied = lastNotify(ctx);
			expect(denied).toContain("blocked");
			expect(denied).not.toContain("expired");
		} finally {
			vi.useRealTimers();
		}
	});

	it("starts a fresh lease clock after a refunded dispatch", async () => {
		vi.useFakeTimers();
		try {
			const { pi, sendUserMessage, command } = createFakePi();
			sendUserMessage.mockImplementationOnce(() => {
				throw new Error("send boom");
			});
			createBoostExtension()(pi);
			const ctx = createFakeContext();

			await command()("run", ctx); // dispatch fails; yield refunded
			vi.setSystemTime(Date.now() + BOOST_LEASE_TTL_MS);

			await command()("run again", ctx); // fresh clock, must succeed
			expect(lastNotify(ctx)).not.toContain("expired");
			expect(await lastStatus(ctx)).toContain("active");
		} finally {
			vi.useRealTimers();
		}
	});

	it.each(["false", "throw"])("retains recovery state when dispatch fails and restore returns %s", async (failure) => {
		const { pi, sendUserMessage, setModel, command } = createFakePi();
		setModel.mockResolvedValueOnce(true);
		if (failure === "false") setModel.mockResolvedValueOnce(false);
		else setModel.mockRejectedValueOnce(new Error("restore failed"));
		sendUserMessage.mockImplementationOnce(() => { throw new Error("send failed"); });
		createBoostExtension()(pi);
		const ctx = createFakeContext();

		await command()("run", ctx);
		expect(setModel).toHaveBeenLastCalledWith(BASELINE);
		expect(await lastStatus(ctx)).toContain("blocked");
		expect(await lastStatus(ctx)).toContain("3 left");
		await command()("run again", ctx);
		expect(lastNotify(ctx)).toContain("blocked");
		expect(setModel).toHaveBeenCalledTimes(2);

		await command()("reset", ctx);
		expect(setModel).toHaveBeenLastCalledWith(BASELINE);
		expect(await lastStatus(ctx)).toContain("off");
		await command()("run after reset", ctx);
		expect(await lastStatus(ctx)).toContain("active");
	});

	it("does not restart the TTL when a boost is denied", async () => {
		vi.useFakeTimers();
		try {
			const { pi, settled, command } = createFakePi();
			createBoostExtension()(pi);
			const ctx = createProblemContext();
			for (let index = 0; index < 3; index++) {
				await command()("challenge", ctx);
				await settled()({}, ctx);
			}
			expect(await lastStatus(ctx)).toContain("0 left");

			vi.setSystemTime(Date.now() + BOOST_LEASE_TTL_MS - 1);
			await command()("plan", ctx);
			expect(lastNotify(ctx)).toContain("lease exhausted");
			vi.setSystemTime(Date.now() + 1);
			await command()("status", ctx);
			expect(lastNotify(ctx)).toContain("expired");
		} finally {
			vi.useRealTimers();
		}
	});

	it("restores the previous TTL and yield budget when a new-prompt dispatch fails", async () => {
		vi.useFakeTimers();
		try {
			const { pi, settled, sendUserMessage, command } = createFakePi();
			createBoostExtension()(pi);
			const ctx = createProblemContext();

			await command()("first", ctx);
			await settled()({}, ctx);
			await command()("challenge", ctx);
			await settled()({}, ctx);
			expect(await lastStatus(ctx)).toContain("1 left");
			vi.setSystemTime(Date.now() + 5 * 60_000);
			sendUserMessage.mockImplementationOnce(() => {
				throw new Error("send boom");
			});
			await command()("second", ctx);
			expect(lastNotify(ctx)).toContain("Boost failed to dispatch");
			expect(await lastStatus(ctx)).toContain("1 left");

			// The refund rolls the TTL back, so the lease still expires on the
			// original clock rather than 5 minutes later.
			vi.setSystemTime(Date.now() + BOOST_LEASE_TTL_MS - 5 * 60_000 + 1);
			await command()("status", ctx);
			expect(lastNotify(ctx)).toContain("expired");
		} finally {
			vi.useRealTimers();
		}
	});

	it("refunds the yield and restores immediately when dispatch throws", async () => {
		const { pi, sendUserMessage, setModel, command } = createFakePi();
		sendUserMessage.mockImplementation(() => {
			throw new Error("send boom");
		});
		createBoostExtension()(pi);
		const ctx = createFakeContext();

		await command()("run", ctx);
		expect(setModel).toHaveBeenLastCalledWith(BASELINE);
		expect(await lastStatus(ctx)).toContain("3 left");
	});
});

describe("opt-in boost thinking", () => {
	it.each([undefined, "highest"])("leaves Pi's model thinking defaults alone for %s", async (level) => {
		configureThinking(level);
		const fake = createFakePi();
		const ctx = createFakeContext();
		createBoostExtension()(fake.pi);
		await fake.command()("run", ctx);
		await fake.settled()({}, ctx);
		expect(fake.sendUserMessage).toHaveBeenCalledOnce();
		expect(fake.getThinkingLevel).not.toHaveBeenCalled();
		expect(fake.setThinkingLevel).not.toHaveBeenCalled();
	});

	it("surfaces a thrown model switch to Pi when no thinking override is configured", async () => {
		const fake = createFakePi();
		createBoostExtension()(fake.pi);
		fake.setModel.mockRejectedValueOnce(new Error("switch failed"));
		await expect(fake.command()("run", createFakeContext())).rejects.toThrow("switch failed");
		expect(fake.getThinkingLevel).not.toHaveBeenCalled();
		expect(fake.setThinkingLevel).not.toHaveBeenCalled();
		expect(fake.sendUserMessage).not.toHaveBeenCalled();
	});

	it.each([["settled", "medium"], ["shutdown", "off"], ["dispatch failure", "xhigh"]] as const)("restores the exact pre-switch level on %s", async (exit, prior) => {
		configureThinking("high");
		const fake = createFakePi();
		fake.setThinkingLevel(prior);
		const ctx = createFakeContext();
		createBoostExtension()(fake.pi);
		const atDispatch = vi.fn(() => fake.getThinkingLevel());
		fake.sendUserMessage.mockImplementation(() => {
			atDispatch();
			if (exit === "dispatch failure") throw new Error("send failed");
		});
		await fake.command()("run", ctx);
		expect(atDispatch).toHaveReturnedWith("high");
		if (exit === "dispatch failure") expect(await lastStatus(ctx)).toContain("3 left");
		else {
			expect(fake.getThinkingLevel()).toBe("high");
			await fake[exit]()({}, ctx);
		}
		expect(fake.setModel.mock.calls).toEqual([[BOOST_MODEL], [BASELINE]]);
		expect(fake.getThinkingLevel()).toBe(prior);
	});

	it.each(["settled", "shutdown"] as const)("handles %s while the boost model switch is pending", async (event) => {
		configureThinking("high");
		const fake = createFakePi();
		const ctx = createFakeContext();
		const switching = deferred<void>();
		const finishSwitch = deferred<boolean>();
		fake.setModel.mockImplementationOnce(() => {
			switching.resolve();
			return finishSwitch.promise;
		});
		createBoostExtension()(fake.pi);
		const command = fake.command()("run", ctx);
		await switching.promise;
		const lifecycle = fake[event]()({}, ctx);
		if (event === "settled") await lifecycle;
		expect(fake.setModel.mock.calls).toEqual([[BOOST_MODEL]]);
		finishSwitch.resolve(true);
		await Promise.all([command, lifecycle]);

		if (event === "settled") {
			expect(fake.sendUserMessage).toHaveBeenCalledOnce();
			expect(fake.getThinkingLevel()).toBe("high");
			await fake.settled()({}, ctx);
		} else {
			expect(fake.sendUserMessage).not.toHaveBeenCalled();
		}
		expect(fake.setModel.mock.calls).toEqual([[BOOST_MODEL], [BASELINE]]);
		expect(fake.getThinkingLevel()).toBe("medium");
	});

	it("does not switch models a second time when shutdown overlaps restoration", async () => {
		configureThinking("high");
		const fake = createFakePi();
		const ctx = createFakeContext();
		createBoostExtension()(fake.pi);
		await fake.command()("run", ctx);
		const finishRestore = deferred<boolean>();
		fake.setModel.mockReturnValueOnce(finishRestore.promise);
		const settled = fake.settled()({}, ctx);
		const shutdown = fake.shutdown()({}, ctx);
		finishRestore.resolve(true);
		await Promise.all([settled, shutdown]);
		expect(fake.setModel.mock.calls).toEqual([[BOOST_MODEL], [BASELINE]]);
		expect(fake.getThinkingLevel()).toBe("medium");
	});

	it.each(["model", "thinking"] as const)("retains the snapshot for reset after %s restoration fails", async (failure) => {
		configureThinking("high");
		const fake = createFakePi();
		const ctx = createFakeContext();
		createBoostExtension()(fake.pi);
		await fake.command()("run", ctx);
		if (failure === "model") fake.setModel.mockResolvedValueOnce(false);
		else fake.setThinkingLevel.mockImplementationOnce(() => {});
		await fake.settled()({}, ctx);
		expect(await lastStatus(ctx)).toContain("blocked");
		await fake.command()("run again", ctx);
		expect(fake.sendUserMessage).toHaveBeenCalledOnce();
		configureThinking(undefined);
		await fake.command()("reset", ctx);
		expect(fake.setModel).toHaveBeenLastCalledWith(BASELINE);
		expect(fake.getThinkingLevel()).toBe("medium");
		expect(await lastStatus(ctx)).toContain("off · 3 left");
	});

	it("does not dispatch or spend a yield if Pi clamps the configured level", async () => {
		configureThinking("high");
		const fake = createFakePi();
		const ctx = createFakeContext();
		createBoostExtension()(fake.pi);
		fake.setThinkingLevel.mockImplementationOnce(() => {});
		await fake.command()("run", ctx);
		expect(lastNotify(ctx)).toContain("does not support thinking level high");
		expect(fake.sendUserMessage).not.toHaveBeenCalled();
		expect(fake.setModel).toHaveBeenLastCalledWith(BASELINE);
		expect(fake.getThinkingLevel()).toBe("medium");
		expect(await lastStatus(ctx)).toContain("off · 3 left");
	});

	it("honors off and refuses to start without a baseline model to restore", async () => {
		configureThinking("off");
		const fake = createFakePi();
		createBoostExtension()(fake.pi);
		const noBaseline = createFakeContext({ model: undefined });
		await fake.command()("run", noBaseline);
		expect(lastNotify(noBaseline)).toContain("select a baseline model");
		expect(fake.setModel).not.toHaveBeenCalled();
		expect(fake.sendUserMessage).not.toHaveBeenCalled();

		const ctx = createFakeContext();
		await fake.command()("run", ctx);
		expect(fake.getThinkingLevel()).toBe("off");
		await fake.settled()({}, ctx);
		expect(fake.getThinkingLevel()).toBe("medium");
	});

	it("leaves the exact baseline untouched when boost auth is rejected", async () => {
		configureThinking("high");
		const fake = createFakePi();
		const ctx = createFakeContext();
		createBoostExtension()(fake.pi);
		fake.setModel.mockResolvedValueOnce(false);
		await fake.command()("run", ctx);
		await fake.settled()({}, ctx);
		expect(fake.setModel.mock.calls).toEqual([[BOOST_MODEL]]);
		expect(fake.setThinkingLevel).not.toHaveBeenCalled();
		expect(fake.getThinkingLevel()).toBe("medium");
		expect(fake.sendUserMessage).not.toHaveBeenCalled();
	});
});

describe("boost settings", () => {
	it("clamps maxYields to the hard cap of 3", async () => {
		expect(await resolveMaxYields()).toBe(3);
	});
});

describe("boost modes", () => {
	function userEntry(text: string): { type: string; message: { role: string; content: string } } {
		return { type: "message", message: { role: "user", content: text } };
	}
	function contextWithBranch(entries: unknown[]): Record<string, unknown> {
		return createFakeContext({ sessionManager: { getBranch: () => entries } });
	}

	it("runs plain mode (default) with verbatim prompt injection", async () => {
		const { pi, sendUserMessage, command } = createFakePi();
		createBoostExtension()(pi);
		const ctx = createFakeContext();

		await command()("fix the leak", ctx);
		const message = String(sendUserMessage.mock.calls[0]?.[0]);
		expect(message).toBe("fix the leak");
	});

	it("runs explicit challenge mode with anti-rut framing", async () => {
		const { pi, sendUserMessage, command } = createFakePi();
		createBoostExtension()(pi);
		const ctx = createFakeContext();

		await command()("challenge fix the leak", ctx);
		const message = String(sendUserMessage.mock.calls[0]?.[0]);
		expect(message.startsWith(FRAME_PREFIX)).toBe(true);
		expect(message).toContain("alternative approaches and one concrete useful next move");
		expect(message.endsWith("fix the leak")).toBe(true);
	});

	it("runs plan mode with a TODO frame that forbids execution", async () => {
		const { pi, sendUserMessage, command } = createFakePi();
		createBoostExtension()(pi);
		const ctx = createFakeContext();

		await command()("plan fix the leak", ctx);
		const message = String(sendUserMessage.mock.calls[0]?.[0]);
		expect(message.startsWith("Produce a concise, actionable TODO plan")).toBe(true);
		expect(message).toContain("This is planning only");
		expect(message).toContain("do not start implementing");
		expect(message.endsWith("fix the leak")).toBe(true);
		expect(message.startsWith(FRAME_PREFIX)).toBe(false);
	});

	it("treats a leading 'plan' in free text as plan mode (documented ambiguity)", async () => {
		const { pi, sendUserMessage, command } = createFakePi();
		createBoostExtension()(pi);
		const ctx = createFakeContext();

		await command()("plan to migrate the parser", ctx);
		const message = String(sendUserMessage.mock.calls[0]?.[0]);
		expect(message.startsWith("Produce a concise")).toBe(true);
		expect(message.endsWith("to migrate the parser")).toBe(true);
	});

	it("lets explicit challenge mode escape the plan ambiguity", async () => {
		const { pi, sendUserMessage, command } = createFakePi();
		createBoostExtension()(pi);
		const ctx = createFakeContext();

		await command()("challenge plan everything twice", ctx);
		const message = String(sendUserMessage.mock.calls[0]?.[0]);
		expect(message.startsWith(FRAME_PREFIX)).toBe(true);
		expect(message.endsWith("plan everything twice")).toBe(true);
	});

	it.each(["plan", "challenge"])("omitted prompt in %s mode boosts the most recent real problem", async (mode) => {
		const { pi, sendUserMessage, command } = createFakePi();
		createBoostExtension()(pi);
		const ctx = contextWithBranch([
			userEntry("the parser breaks on nested quotes"),
			userEntry("Challenge prior assumptions and inspect the underlying problem rather than repeating recent failed approaches.\n\nolder boost prompt"),
		]);

		await command()(mode, ctx);
		const message = String(sendUserMessage.mock.calls[0]?.[0]);
		expect(message.endsWith("the parser breaks on nested quotes")).toBe(true);
		if (mode === "plan") expect(message.startsWith("Produce a concise")).toBe(true);
		else expect(message.startsWith(FRAME_PREFIX)).toBe(true);
	});

	it("skips boost-injected prompts when finding current-problem context", async () => {
		const { pi, sendUserMessage, command } = createFakePi();
		createBoostExtension()(pi);
		// Latest entries are boost-injected; the real problem is earlier in the branch.
		const ctx = contextWithBranch([
			userEntry("the flaky test only fails under load"),
			userEntry("Produce a concise, actionable TODO plan for the request below: list the concrete steps, their dependencies, and the first step to take. This is planning only — do not start implementing, modify files, or treat it as authorization to execute; the user will review the plan first.\n\nolder plan prompt"),
		]);

		await command()("challenge", ctx);
		const message = String(sendUserMessage.mock.calls[0]?.[0]);
		expect(message.endsWith("the flaky test only fails under load")).toBe(true);
	});

	it("reads array-form user message content", async () => {
		const { pi, sendUserMessage, command } = createFakePi();
		createBoostExtension()(pi);
		const ctx = contextWithBranch([
			{ type: "message", message: { role: "user", content: [{ type: "text", text: "array-form problem" }] } },
		]);

		await command()("plan", ctx);
		expect(String(sendUserMessage.mock.calls[0]?.[0]).endsWith("array-form problem")).toBe(true);
	});

	it("denies an omitted prompt with no recent problem without consuming a yield", async () => {
		const { pi, setModel, command } = createFakePi();
		createBoostExtension()(pi);
		const ctx = createFakeContext(); // no sessionManager, no branch

		await command()("plan", ctx);
		expect(lastNotify(ctx)).toContain("no prompt given and no recent user problem");
		expect(setModel).not.toHaveBeenCalled();
		expect(await lastStatus(ctx)).toContain("3 left");
	});

	it("keeps exact subcommands ahead of mode parsing", async () => {
		const { pi, setModel, command } = createFakePi();
		createBoostExtension()(pi);
		const ctx = contextWithBranch([userEntry("plan is just my word")]);

		await command()("clear", ctx);
		expect(lastNotify(ctx)).toContain("cleared");
		expect(setModel).not.toHaveBeenCalled();

		await command()("status", ctx);
		expect(lastNotify(ctx)).toContain("Boost:");
	});
});
