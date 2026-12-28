/** matrix-js-sdk adapter implementing MatrixClientAdapter. */

import {
	MAX_SYNC_CONSUMED_IDS,
	MAX_SYNC_EVENT_ID_LENGTH,
	type MatrixAdapterCallbacks,
	type MatrixClientAdapter,
	type MatrixInboundEvent,
	type MatrixMembershipEvent,
	type SyncStateStore,
} from "./adapter.js";
import { pinnedFetch, verifyBackend, verifyBoundRoom } from "./private-binding.js";
import { BoundedTaskSet } from "./resource-bounds.js";
import type { EchoOptions } from "./private-echo.js";
import type { MatrixConfig } from "./types.js";

// biome-ignore lint/suspicious/noExplicitAny: matrix-js-sdk is dynamically imported
type AnySdk = any;

const SYNC_TIMEOUT_MS = 30_000;
const IGNORED_PREFIXES = ["MatrixRTCSession", "MatrixRTC"] as const;
const PUSH_RULE_RE = /^(Missing|Adding) default global (?:override|underride) push rule /;
const SPAN_RE = /^\[([^\]]+)\]\s+/;

function formatArg(arg: unknown): string {
	if (typeof arg === "string") return arg;
	if (arg instanceof Error) return arg.message;
	try { return JSON.stringify(arg) ?? String(arg); } catch { return String(arg); }
}

function isIgnoredLog(message: string): boolean {
	let text = message.trimStart();
	if (PUSH_RULE_RE.test(text)) return true;
	const span = text.match(SPAN_RE);
	if (span) {
		if (IGNORED_PREFIXES.some((p) => (span[1] ?? "").startsWith(p))) return true;
		text = text.slice(span[0].length).trimStart();
	}
	return IGNORED_PREFIXES.some((p) => text.startsWith(p));
}

function routeLog(onLog: MatrixAdapterCallbacks["onLog"] | undefined, args: unknown[], level: "warning" | "error"): void {
	const msg = args.map(formatArg).join(" ");
	if (!isIgnoredLog(msg)) onLog?.(msg, level);
}

/** Filter existing SDK module loggers and future getChild() loggers without touching global loglevel. */
export async function silenceSdkGlobalLogger(onLog?: MatrixAdapterCallbacks["onLog"]): Promise<void> {
	try {
		const [{ logger }, { default: loglevel }] = await Promise.all([import("matrix-js-sdk/lib/logger.js"), import("loglevel")]);
		const factory: typeof loglevel.methodFactory = (m) =>
			m === "warn" ? (...a: unknown[]) => routeLog(onLog, a, "warning")
				: m === "error" ? (...a: unknown[]) => routeLog(onLog, a, "error") : () => {};
		Object.assign(logger, { methodFactory: factory });
		if ("rebuild" in logger && typeof logger.rebuild === "function") logger.rebuild();
		for (const [name, cached] of Object.entries(loglevel.getLoggers())) {
			if (name !== "matrix" && !name.startsWith("matrix-")) continue;
			cached.methodFactory = factory;
			cached.rebuild();
		}
	} catch { /* Deep import shape may vary; per-client logger still applies. */ }
}

function createSdkLogger(onLog?: MatrixAdapterCallbacks["onLog"]): AnySdk {
	const logger: AnySdk = {
		trace() {}, debug() {}, info() {}, log() {},
		warn: (...a: unknown[]) => routeLog(onLog, a, "warning"),
		error: (...a: unknown[]) => routeLog(onLog, a, "error"),
		getChild: () => logger,
	};
	return logger;
}

export class MatrixJsSdkAdapter implements MatrixClientAdapter {
	private readonly syncState: SyncStateStore;
	private readonly canPersistCursor?: () => boolean;
	private readonly callbackTasks = new BoundedTaskSet(8);
	private client?: AnySdk;
	private callbacks?: MatrixAdapterCallbacks;
	private connected = false;
	private latestToken: string | null = null;
	private persistedToken: string | null = null;
	private consumedEventIds = new Set<string>();
	private consumedVersion = 0;
	private persistedConsumedVersion = 0;
	private cursorWrites: Promise<void> = Promise.resolve();
	private pendingTimeline = 0;
	private stopping = false;
	private bindingFailed = false;
	private cancelPrepared?: () => void;
	private startWallClockMs = Date.now();
	private resumedFromSavedToken = false;
	crypto = null;

	private readonly echo?: EchoOptions;
	private closeEcho?: () => Promise<void>;

	constructor(syncState: SyncStateStore, options: { canPersistCursor?: () => boolean; echo?: EchoOptions } = {}) {
		this.echo = options.echo;
		this.syncState = syncState;
		this.canPersistCursor = options.canPersistCursor;
	}

	async start(config: MatrixConfig, callbacks: MatrixAdapterCallbacks): Promise<void> {
		this.stopping = false;
		this.bindingFailed = false;
		this.pendingTimeline = 0;
		this.callbackTasks.open();
		this.callbacks = callbacks;
		this.startWallClockMs = Date.now();
		if (config.privateBinding) await verifyBackend(config.homeserver, config.privateBinding.backend);
		const checkpoint = await this.syncState.load();
		const savedToken = checkpoint?.nextBatch ?? null;
		this.consumedEventIds = new Set(checkpoint?.consumedEventIds);
		this.consumedVersion = this.persistedConsumedVersion = 0;

		const sdk: AnySdk = await import("matrix-js-sdk").catch((err) => {
			throw new Error(`matrix-js-sdk is not installed. Run \`npm install matrix-js-sdk\`. Original error: ${(err as Error).message}`);
		});
		await silenceSdkGlobalLogger(callbacks.onLog);

		const store = new sdk.MemoryStore();
		this.resumedFromSavedToken = Boolean(savedToken);
		this.latestToken = this.persistedToken = savedToken;
		if (savedToken) {
			store.setSyncToken(savedToken);
			store.getSavedSyncToken = async () => savedToken;
		}

		let hydrate = Boolean(this.echo && savedToken);
		this.client = sdk.createClient({
			baseUrl: config.homeserver, accessToken: config.accessToken, userId: config.userId,
			...(config.privateBinding && this.echo ? { deviceId: config.privateBinding.deviceId } : {}),
			store, logger: createSdkLogger(callbacks.onLog),
			...(config.privateBinding ? { fetchFn: async (url: string | URL, init?: RequestInit) => {
				if (this.bindingFailed) throw new Error("Matrix private binding suspended");
				const target = new URL(url);
				const path = target.pathname;
				if (hydrate && path.endsWith("/sync") && target.searchParams.get("since") === savedToken) {
					// Ask for room state on this existing sync; preserve since, filter and text replay guards.
					target.searchParams.set("full_state", "true");
					const response = await pinnedFetch(config, target, init);
					if (response.ok) hydrate = false;
					return response;
				}
				if (path.includes("/send/")) {
					const room = [config.roomId, config.sharedRoomId].find(id =>
						id && path.startsWith(`/_matrix/client/v3/rooms/${encodeURIComponent(id)}/send/m.room.message/`));
					if (!room) throw new Error("Matrix private destination refused");
					await verifyBoundRoom(config, room);
				}
				return pinnedFetch(config, url, init);
			} } : {}),
		});

		this.bindSync(sdk, callbacks);
		this.bindMembership(sdk, config, callbacks);
		this.bindTimeline(sdk, config, callbacks);
		if (config.verifyIdentity || config.privateBinding) await this.verifyCredentialIdentity(config);
		if (config.privateBinding) {
			await verifyBoundRoom(config, config.roomId!);
			if (config.sharedRoomId) await verifyBoundRoom(config, config.sharedRoomId);
		}
		await this.client.startClient({ initialSyncLimit: 1 });
		await this.waitForPrepared(sdk, SYNC_TIMEOUT_MS);
		if (config.privateBinding && this.echo && !this.stopping) {
			try {
				const { attachPrivateEcho } = await import("./private-echo.js");
				if (!this.stopping && !this.bindingFailed) this.closeEcho = attachPrivateEcho(this.client, config, this.echo);
			} catch { callbacks.onLog?.("Matrix echo unavailable", "warning"); }
		}
	}

	async stop(): Promise<void> {
		this.stopping = true;
		this.cancelPrepared?.();
		this.cancelPrepared = undefined;
		await this.closeEcho?.().catch(() => {});
		this.closeEcho = undefined;
		const drain = this.callbackTasks.closeAndDrain();
		if (this.client) await Promise.resolve(this.client.stopClient()).catch(() => {});
		await drain;
		await this.cursorWrites;
		this.client = undefined;
		this.connected = false;
		this.callbacks?.onConnectionChange?.(false);
	}

	private requireClient(): AnySdk {
		if (!this.client) throw new Error("Matrix client is not started");
		return this.client;
	}

	async joinRoom(roomId: string): Promise<void> { await this.requireClient().joinRoom(roomId); }
	async leaveRoom(roomId: string): Promise<void> { await this.requireClient().leave(roomId); }
	async sendMessage(roomId: string, content: Record<string, unknown>): Promise<{ eventId: string }> {
		const res = await this.requireClient().sendEvent(roomId, "m.room.message", content);
		return { eventId: res.event_id ?? "" };
	}
	isConnected(): boolean { return this.connected; }

	private async verifyCredentialIdentity(config: MatrixConfig): Promise<void> {
		let whoamiUser: unknown;
		try {
			const who = await this.requireClient().whoami();
			if (config.privateBinding && (who?.device_id !== config.privateBinding.deviceId || who.is_guest)) throw new Error("Device mismatch");
			whoamiUser = who?.user_id;
		} catch (error) {
			const code = error && typeof error === "object" && "errcode" in error ? error.errcode : undefined;
			const safe = typeof code === "string" && /^M_[A-Z0-9_]{1,60}$/.test(code) ? `errcode ${code}` : "error Error";
			throw new Error(`matrix: credential identity could not be verified (${safe}); refusing to sync or join`);
		}
		if (whoamiUser !== config.userId) {
			throw new Error("matrix: credential identity mismatch — resolved token does not belong to the rendered matrix.userId; refusing to sync or join");
		}
	}

	private bindSync(sdk: AnySdk, callbacks: MatrixAdapterCallbacks): void {
		this.client?.on(sdk.ClientEvent.Sync, async (state: string, _prev: string | null, data?: AnySdk) => {
			if (this.bindingFailed) return;
			const connected = state === "PREPARED" || state === "SYNCING" || state === "CATCHUP";
			if (connected !== this.connected) { this.connected = connected; callbacks.onConnectionChange?.(connected); }
			if (!connected) return;
			const token = data?.nextSyncToken ?? data?.next_batch;
			if (typeof token !== "string" || !token) return;
			this.latestToken = token;
			await this.flushCursor();
		});
	}

	private bindMembership(sdk: AnySdk, config: MatrixConfig, callbacks: MatrixAdapterCallbacks): void {
		this.client?.on(sdk.RoomMemberEvent.Membership, (event: AnySdk, member: AnySdk) => {
			if (member.userId !== config.userId) return;
			const roomId = event.getRoomId?.() ?? event.room_id;
			const membership = member.membership as string;
			if (!roomId || !membership) return;
			const normalised: MatrixMembershipEvent = { roomId, sender: event.getSender?.(), userId: config.userId, membership };
			this.runCallback("membership", callbacks, () => callbacks.onMembership(normalised));
		});
	}

	private bindTimeline(sdk: AnySdk, config: MatrixConfig, callbacks: MatrixAdapterCallbacks): void {
		this.client?.on(sdk.RoomEvent.Timeline, (event: AnySdk, _room: AnySdk | null, toStart: boolean, removed?: boolean) => {
			if (toStart || removed || event.getType?.() !== "m.room.message") return;
			const raw = event.event as Record<string, unknown> | undefined;
			const sender = event.getSender?.();
			if (!raw || sender === config.userId) return;
			const status = event.getStatus?.();
			const eventId = event.getId?.() ?? `${Date.now()}`;
			if (this.consumedEventIds.has(eventId)) return;
			const timestampMs = event.getTs?.() ?? Date.now();
			const normalised: MatrixInboundEvent = {
				roomId: event.getRoomId?.() ?? `${config.userId}-unknown`,
				sender: sender ?? "unknown",
				eventId,
				timestampMs,
				content: (raw.content as Record<string, unknown>) ?? {},
				isHistorical: !this.resumedFromSavedToken && timestampMs < this.startWallClockMs,
				isLocalEcho: status !== undefined && status !== null && status !== "SENT",
			};
			this.pendingTimeline++;
			const ok = this.runCallback("timeline", callbacks, async () => {
				try {
					if (!this.bindingFailed) await callbacks.onMessage(normalised);
				} catch (error) {
					if (config.privateBinding) {
						// Do not checkpoint past a failed admission check. Resume only after operator review.
						this.bindingFailed = true;
						this.connected = false;
						callbacks.onConnectionChange?.(false);
						void this.closeEcho?.().catch(() => {});
						this.client?.stopClient();
					}
					throw error;
				} finally {
					this.pendingTimeline--;
					if (this.pendingTimeline === 0 && !this.stopping) await this.flushCursor();
				}
			});
			if (!ok) this.pendingTimeline--;
		});
	}

	async flushCursor(consumedEventIds: readonly string[] = []): Promise<void> {
		for (const id of consumedEventIds) {
			if (!id || id.length > MAX_SYNC_EVENT_ID_LENGTH || this.consumedEventIds.has(id)) continue;
			if (this.consumedEventIds.size === MAX_SYNC_CONSUMED_IDS) {
				const oldest = this.consumedEventIds.values().next().value;
				if (oldest !== undefined) this.consumedEventIds.delete(oldest);
			}
			this.consumedEventIds.add(id);
			this.consumedVersion++;
		}
		const token = this.latestToken;
		if (!token || this.stopping || this.bindingFailed || this.pendingTimeline > 0) return;
		if (this.canPersistCursor && !this.canPersistCursor()) return;
		this.cursorWrites = this.cursorWrites.then(async () => {
			const version = this.consumedVersion;
			if (token === this.persistedToken && version === this.persistedConsumedVersion) return;
			try {
				await this.syncState.save({ nextBatch: token, consumedEventIds: [...this.consumedEventIds] });
				this.persistedToken = token;
				this.persistedConsumedVersion = version;
			} catch (err) {
				this.callbacks?.onLog?.(`failed to persist sync token: ${(err as Error).message}`, "error");
			}
		});
		await this.cursorWrites;
	}

	private runCallback(kind: "membership" | "timeline", callbacks: MatrixAdapterCallbacks, op: () => void | Promise<void>): boolean {
		const ok = this.callbackTasks.tryRun(op, (err) => {
			callbacks.onLog?.(`Matrix ${kind} callback failed: ${err instanceof Error ? err.message : String(err)}`, "error");
		});
		if (!ok) callbacks.onLog?.(`Matrix ${kind} event dropped: callback queue overflow.`, "warning");
		return ok;
	}

	private waitForPrepared(sdk: AnySdk, timeoutMs: number): Promise<void> {
		return new Promise((resolve, reject) => {
			if (!this.client) return reject(new Error("Matrix client is not started"));
			let settled = false;
			const finish = (err?: Error) => {
				if (settled) return;
				settled = true;
				clearTimeout(deadline);
				if (this.cancelPrepared === cancel) this.cancelPrepared = undefined;
				this.client?.off(sdk.ClientEvent.Sync, handler);
				if (err) reject(err); else resolve();
			};
			const cancel = () => finish(new Error("Matrix client stopped before sync reached prepared state"));
			const deadline = setTimeout(() => finish(new Error(`Matrix sync did not reach prepared state within ${timeoutMs}ms`)), timeoutMs);
			const handler = (state: string, _prev: string | null, data?: AnySdk) => {
				if (settled) return;
				if (state === "PREPARED" || state === "SYNCING") finish();
				else if (state === "STOPPED") cancel();
				else if (state === "ERROR" && data?.error?.errcode === "M_UNKNOWN_TOKEN") {
					finish(new Error("Matrix sync failed: invalid access token (M_UNKNOWN_TOKEN)"));
				} else this.client?.once(sdk.ClientEvent.Sync, handler);
			};
			this.cancelPrepared = cancel;
			this.client.once(sdk.ClientEvent.Sync, handler);
		});
	}
}
