import { spawn } from "node:child_process";
import { isAbsolute } from "node:path";
import type { Readable, Writable } from "node:stream";
import {
	MAX_INPUT_BYTES, MAX_OUTPUT_BYTES, MAX_VOICE_REPLY, MAX_VOICE_TRANSCRIPT,
	type VoiceCallInput, type VoiceCallOutput,
} from "../../lib/voice.js";
import { attachBoundedLineReader, bounded, decodeCanonicalBase64, isPlainObject } from "./primitives.js";

export interface VoiceMediaKey { readonly index: number; readonly key: string; }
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
	readonly sfuRoom?: string;
	readonly peerIdentity?: "msc4195";
}
interface VoiceLaunch {
	readonly audio?: "pcm-v1";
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
const MEDIA_KEY_RE = /^[A-Za-z0-9+/]{22}==$/;
const hasFlag = (args: readonly string[], flag: string): boolean => args.some((a) => a === flag || a.startsWith(`${flag}=`));
const validId = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v > 0;

function launchChild(launch: VoiceLaunch): VoiceChild {
	return spawn(launch.executable, launch.args, { shell: false, env: launch.env ?? {}, stdio: ["pipe", "pipe", "ignore"] });
}

export function cleanMediaKey(value: VoiceMediaKey | undefined, local: boolean): VoiceMediaKey | undefined {
	if (!value || !Number.isInteger(value.index) || value.index < 0 || value.index > (local ? 0 : 255)
		|| typeof value.key !== "string" || !MEDIA_KEY_RE.test(value.key)) return;
	const bytes = decodeCanonicalBase64(value.key);
	return bytes?.length === 16 ? { index: value.index, key: value.key } : undefined;
}

function strictWss(value: unknown): string | undefined {
	if (typeof value !== "string" || !/^wss:\/\//i.test(value) || /[\s\\?#]/.test(value)) return;
	try {
		const u = new URL(value);
		return u.protocol === "wss:" && !u.username && !u.password && !u.search && !u.hash
			? `${u.protocol}//${u.host}${u.pathname}` : undefined;
	} catch { return undefined; }
}

/** True when `url` exactly matches the pinned canonical `wss://` SFU URL and room shape. */
export function matchesTrustedLocalSfu(url: string, policy: TrustedLocalSfuPolicy): boolean {
	const pinned = typeof policy?.sfuUrl === "string" ? strictWss(policy.sfuUrl) : undefined;
	return Boolean(pinned) && pinned === strictWss(url)
		&& (policy.sfuRoom === undefined || (bounded(policy.sfuRoom, 255) && !/\s/.test(policy.sfuRoom)));
}

function buildJoinFrame(
	launch: VoiceLaunch,
	join: VoiceJoin | TrustedLocalVoiceJoin,
	trustedLocalSfu?: TrustedLocalSfuPolicy & { readonly readyBy: number },
): object | undefined {
	const { url, token, peer } = join;
	if (!isAbsolute(launch.executable) || !bounded(url, 2_048) || !bounded(token, 8_192) || !bounded(peer, 1_024)) return;
	const localFlag = hasFlag(launch.args, "--trusted-local-sfu");
	let frame: object;
	if (trustedLocalSfu) {
		const pinnedUrl = strictWss(url);
		if (!Number.isSafeInteger(trustedLocalSfu.readyBy) || trustedLocalSfu.readyBy <= Date.now()
			|| !pinnedUrl || !trustedLocalSfu.sfuRoom || !matchesTrustedLocalSfu(url, trustedLocalSfu)
			|| !("policy" in join) || join.policy !== "trusted-local-sfu" || join.sfuRoom !== trustedLocalSfu.sfuRoom
			|| "mediaKeys" in join || localFlag || hasFlag(launch.args, "--require-e2ee")) return;
		frame = { type: "join", url: pinnedUrl, token, peer, policy: "trusted-local-sfu", sfuRoom: join.sfuRoom };
	} else {
		if ("policy" in join || localFlag) return;
		const local = cleanMediaKey(join.mediaKeys?.local, true);
		const remote = cleanMediaKey(join.mediaKeys?.remote, false);
		if (!local || !remote || local.key === remote.key) return;
		try {
			const u = new URL(url);
			if ((u.protocol !== "https:" && u.protocol !== "wss:") || u.username || u.password) return;
		} catch { return; }
		frame = { type: "join", url, token, peer, mediaKeys: { local, remote } };
	}
	return launch.audio === "pcm-v1" ? { ...frame, audio: "pcm-v1" } : frame;
}

/** Owns one local JSONL child process; no model/Matrix access or inherited env. */
export function openVoiceStdio(
	launch: VoiceLaunch,
	join: VoiceJoin | TrustedLocalVoiceJoin,
	hooks: VoiceCallInput,
	startChild = launchChild,
	trustedLocalSfu?: TrustedLocalSfuPolicy & { readonly readyBy: number },
): VoiceCallOutput | undefined {
	const pcm = launch.audio === "pcm-v1";
	if (launch.audio !== undefined && (!pcm || !hooks.audio)) return;
	const joinFrame = buildJoinFrame(launch, join, trustedLocalSfu);
	if (!joinFrame) return;

	const trusted = Boolean(trustedLocalSfu);
	const trustedSfuRoom = trustedLocalSfu?.sfuRoom;
	const readyBy = trustedLocalSfu ? trustedLocalSfu.readyBy : Infinity;
	const lineLimit = pcm ? 4 * Math.ceil(MAX_INPUT_BYTES / 3) + 128 : MAX_LINE_BYTES;

	let child: VoiceChild;
	try { child = startChild({ ...launch, args: [...launch.args, trusted ? "--trusted-local-sfu" : "--require-e2ee"] }); }
	catch { return; }

	let closed = false;
	let ready = false;
	let playback: { id?: number; finish(): void } | undefined;
	let closeReader = () => {};

	const stop = (terminate = true) => {
		if (closed) return;
		closed = true;
		clearTimeout(readyDeadline);
		closeReader();
		playback?.finish();
		if (terminate) { try { child.kill(); } catch { /* already gone */ } }
		hooks.disconnected();
	};
	const write = (frame: object): boolean => {
		try { return child.stdin.write(`${JSON.stringify(frame)}\n`); } catch { return false; }
	};
	const receive = (raw: Buffer) => {
		try {
			const frame: unknown = JSON.parse(raw.toString("utf8"));
			if (!isPlainObject(frame) || frame.type === "end") return stop();
			if (frame.type === "ready") {
				if (ready || frame.audio !== launch.audio || Date.now() >= readyBy || (trusted
					? frame.encrypted !== false || frame.policy !== "trusted-local-sfu" || frame.dtlsSrtp !== true || frame.sfuRoom !== trustedSfuRoom
					: frame.encrypted !== true || frame.policy === "trusted-local-sfu")) return stop();
				ready = true;
				clearTimeout(readyDeadline);
				return;
			}
			if (!ready || !validId(frame.id)) return stop();
			if (frame.type === "start") { if (!hooks.start(frame.id)) stop(); return; }
			if (pcm && frame.type === "played") { if (frame.id === playback?.id) playback.finish(); return; }
			if (pcm && frame.type === "audio") {
				const audio = typeof frame.pcm === "string" && frame.pcm.length ? decodeCanonicalBase64(frame.pcm) : undefined;
				if (!audio || audio.length > MAX_INPUT_BYTES || audio.length % 2 || !hooks.audio?.(frame.id, audio)) stop();
				return;
			}
			if (!pcm && frame.type === "turn") {
				if (!bounded(frame.text, MAX_VOICE_TRANSCRIPT) || !hooks.final(frame.id, frame.text.trim())) stop();
				return;
			}
		} catch { /* protocol errors stay private */ }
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
	closeReader = attachBoundedLineReader(child.stdout, lineLimit, receive, fail, { zeroOnClose: true });
	if (!write(joinFrame)) stop();

	return {
		play: pcm ? async (id, audio, signal) => {
			if (closed || !ready || signal.aborted) return;
			if (!validId(id) || !audio.length || audio.length % 2 || audio.length > MAX_OUTPUT_BYTES || playback) return stop();
			await new Promise<void>((resolve) => {
				const timeout = setTimeout(fail, 65_000).unref();
				const send = () => {
					if (closed || signal.aborted || !playback) return;
					playback.id = id;
					try { child.stdin.write(`${JSON.stringify({ type: "audio", id, pcm: audio.toString("base64") })}\n`); }
					catch { stop(); }
				};
				const finish = () => {
					child.stdin.off("drain", send);
					clearTimeout(timeout);
					signal.removeEventListener("abort", finish);
					playback = undefined;
					resolve();
				};
				playback = { finish };
				signal.addEventListener("abort", finish, { once: true });
				if (child.stdin.writableNeedDrain) child.stdin.once("drain", send);
				else send();
			});
		} : undefined,
		reply(id, text) {
			if (!pcm && !closed && ready && validId(id) && bounded(text, MAX_VOICE_REPLY) && !write({ type: "reply", id, text })) stop();
		},
		hangup() {
			if (closed) return;
			write({ type: "hangup" });
			stop();
		},
	};
}
