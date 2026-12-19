import { spawn } from "node:child_process";
import { isAbsolute } from "node:path";
import type { Readable, Writable } from "node:stream";
import { MAX_VOICE_REPLY, MAX_VOICE_TRANSCRIPT, type VoiceCallInput, type VoiceCallOutput } from "../../lib/voice.js";

export interface VoiceMediaKey {
	readonly index: number;
	readonly key: string;
}

export interface VoiceJoin {
	readonly url: string;
	readonly token: string;
	readonly peer: string;
	readonly mediaKeys: { readonly local: VoiceMediaKey; readonly remote: VoiceMediaKey };
}

export interface TrustedLocalVoiceJoin {
	readonly url: string;
	readonly token: string;
	readonly peer: string;
	readonly policy: "trusted-local-sfu";
	readonly sfuRoom: string;
}

export interface TrustedLocalSfuPolicy {
	readonly sfuUrl: string;
	readonly sfuRoom: string;
	/** Explicit client-server issuer identity profile; omission retains legacy. */
	readonly peerIdentity?: "msc4195";
}

interface VoiceLaunch {
	/** Trusted, absolute executable path and fixed args; no join data in either. */
	readonly executable: string;
	readonly args: readonly string[];
	readonly env?: Readonly<Record<string, string>>;
}

interface VoiceChild {
	readonly stdin: Writable;
	readonly stdout: Readable;
	on(event: "error" | "exit" | "close", listener: () => void): unknown;
	kill(): unknown;
}

const MAX_LINE_BYTES = 32 * 1024;

function launchChild(launch: VoiceLaunch): VoiceChild {
	return spawn(launch.executable, launch.args, { shell: false, env: launch.env ?? {}, stdio: ["pipe", "pipe", "ignore"] });
}

function bounded(value: unknown, max: number): value is string {
	return typeof value === "string" && value.length <= max && Boolean(value.trim());
}

export function cleanMediaKey(value: VoiceMediaKey | undefined, local: boolean): VoiceMediaKey | undefined {
	if (!value || !Number.isInteger(value.index) || value.index < 0 || value.index > (local ? 0 : 255) ||
		typeof value.key !== "string" || !/^[A-Za-z0-9+/]{22}==$/.test(value.key)) return;
	const bytes = Buffer.from(value.key, "base64");
	if (bytes.length !== 16 || bytes.toString("base64") !== value.key) return;
	return { index: value.index, key: value.key };
}

/** Canonical wss URL: wss only, no credentials, query, or hash. */
function strictWss(value: unknown): string | undefined {
	if (typeof value !== "string" || !/^wss:\/\//i.test(value) || /[\s\\?#]/.test(value)) return;
	let endpoint: URL;
	try { endpoint = new URL(value); } catch { return; }
	if (endpoint.protocol !== "wss:" || endpoint.username || endpoint.password || endpoint.search || endpoint.hash) return;
	return `${endpoint.protocol}//${endpoint.host}${endpoint.pathname}`;
}

/** True when url exactly matches the pinned canonical wss SFU URL. */
export function matchesTrustedLocalSfu(url: string, policy: TrustedLocalSfuPolicy): boolean {
	const pinned = typeof policy?.sfuUrl === "string" ? strictWss(policy.sfuUrl) : undefined;
	return Boolean(pinned) && pinned === strictWss(url) && bounded(policy.sfuRoom, 255) && !/\s/.test(policy.sfuRoom);
}

function validId(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

/** Owns one local child. No model/Matrix access, inherited env, or relayed diagnostics.
 *  Turn order/staleness/cancellation/uniqueness are delegated to the core hooks. */
export function openVoiceStdio(
	launch: VoiceLaunch,
	join: VoiceJoin | TrustedLocalVoiceJoin,
	hooks: VoiceCallInput,
	startChild = launchChild,
	trustedLocalSfu?: TrustedLocalSfuPolicy & { readonly readyBy: number },
): VoiceCallOutput | undefined {
	const { url, token, peer } = join;
	if (!isAbsolute(launch.executable) || !bounded(url, 2_048) || !bounded(token, 8_192) || !bounded(peer, 1_024)) return;
	const trusted = Boolean(trustedLocalSfu);
	const trustedSfuRoom = trustedLocalSfu?.sfuRoom;
	const readyBy = trustedLocalSfu ? trustedLocalSfu.readyBy : Infinity;
	if (trustedLocalSfu && (!Number.isSafeInteger(readyBy) || readyBy <= Date.now())) return;
	const localFlag = launch.args.some((arg) => arg === "--trusted-local-sfu" || arg.startsWith("--trusted-local-sfu="));
	let joinFrame: object;
	if (trustedLocalSfu) {
		const pinnedUrl = strictWss(url);
		if (!pinnedUrl || !matchesTrustedLocalSfu(url, trustedLocalSfu) || !("policy" in join) || join.policy !== "trusted-local-sfu" ||
			join.sfuRoom !== trustedLocalSfu.sfuRoom || "mediaKeys" in join || localFlag ||
			launch.args.some((arg) => arg === "--require-e2ee" || arg.startsWith("--require-e2ee="))) return;
		joinFrame = { type: "join", url: pinnedUrl, token, peer, policy: "trusted-local-sfu", sfuRoom: join.sfuRoom };
	} else {
		if ("policy" in join || localFlag) return;
		const local = cleanMediaKey(join.mediaKeys?.local, true);
		const remote = cleanMediaKey(join.mediaKeys?.remote, false);
		if (!local || !remote || local.key === remote.key) return;
		try {
			const endpoint = new URL(url);
			if ((endpoint.protocol !== "https:" && endpoint.protocol !== "wss:") || endpoint.username || endpoint.password) return;
		} catch { return; }
		joinFrame = { type: "join", url, token, peer, mediaKeys: { local, remote } };
	}
	let child: VoiceChild;
	try { child = startChild({ ...launch, args: [...launch.args, trusted ? "--trusted-local-sfu" : "--require-e2ee"] }); } catch { return; }
	let closed = false;
	let ready = false;
	let partial = Buffer.alloc(0);

	const stop = (terminate = true) => {
		if (closed) return;
		closed = true;
		clearTimeout(readyDeadline);
		partial = Buffer.alloc(0);
		if (terminate) {
			try { child.kill(); } catch { /* already gone */ }
		}
		hooks.disconnected();
	};
	const write = (frame: object): boolean => {
		try { return child.stdin.write(`${JSON.stringify(frame)}\n`); } catch { return false; }
	};
	const receive = (line: Buffer) => {
		try {
			const value: unknown = JSON.parse(line.toString("utf8"));
			if (!value || typeof value !== "object" || Array.isArray(value)) return stop();
			const frame = value as Record<string, unknown>;
			if (frame.type === "end") return stop();
			if (frame.type === "ready") {
				if (ready || Date.now() >= readyBy || (trusted
					? frame.encrypted !== false || frame.policy !== "trusted-local-sfu" || frame.dtlsSrtp !== true || frame.sfuRoom !== trustedSfuRoom
					: frame.encrypted !== true || frame.policy === "trusted-local-sfu")) return stop();
				ready = true;
				clearTimeout(readyDeadline);
				return;
			}
			if (!ready || !validId(frame.id)) return stop();
			if (frame.type === "start") {
				if (!hooks.start(frame.id)) return stop();
				return;
			}
			if (frame.type === "turn") {
				if (!bounded(frame.text, MAX_VOICE_TRANSCRIPT) || !hooks.final(frame.id, frame.text.trim())) return stop();
				return;
			}
		} catch { /* protocol errors and raw child diagnostics stay private */ }
		stop();
	};

	const fail = () => stop();
	const readyDeadline = setTimeout(fail, Math.min(10_000, Math.max(0, readyBy - Date.now()))).unref();
	child.on("error", fail);
	child.on("exit", () => stop(false));
	child.on("close", () => { stop(false); hooks.released(); });
	child.stdin.on("error", fail);
	child.stdout.on("error", fail);
	child.stdout.on("end", fail);
	child.stdout.on("close", fail);
	child.stdout.on("data", (chunk: Buffer) => {
		let offset = 0;
		while (!closed && offset < chunk.length) {
			const newline = chunk.indexOf(10, offset);
			const end = newline < 0 ? chunk.length : newline;
			if (partial.length + end - offset > MAX_LINE_BYTES) return stop();
			const bytes = chunk.subarray(offset, end);
			if (newline < 0) { partial = Buffer.concat([partial, bytes]); return; }
			const line = partial.length ? Buffer.concat([partial, bytes]) : bytes;
			partial = Buffer.alloc(0);
			receive(line);
			offset = newline + 1;
		}
	});
	// Once a child exists, its owner waits for close even if the first write fails.
	if (!write(joinFrame)) stop();

	return {
		reply(id, text) {
			if (closed || !ready || !validId(id) || !bounded(text, MAX_VOICE_REPLY)) return;
			if (!write({ type: "reply", id, text })) stop();
		},
		hangup() {
			if (closed) return;
			write({ type: "hangup" }); // Best effort; only this child is then terminated.
			stop();
		},
	};
}
