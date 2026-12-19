import { spawn } from "node:child_process";
import { isAbsolute } from "node:path";
import type { Readable, Writable } from "node:stream";

export interface VoiceJoin {
	readonly url: string;
	readonly token: string;
	readonly peer: string;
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
const MAX_VOICE_TRANSCRIPT = 4_000;
export const MAX_VOICE_REPLY = 2_000;

function launchChild(launch: VoiceLaunch): VoiceChild {
	return spawn(launch.executable, launch.args, { shell: false, env: launch.env ?? {}, stdio: ["pipe", "pipe", "ignore"] });
}

function bounded(value: unknown, max: number): value is string {
	return typeof value === "string" && value.length <= max && Boolean(value.trim());
}

/** Owns one local child. No model/Matrix access, inherited env, or relayed diagnostics. */
export function openVoiceStdio(
	launch: VoiceLaunch,
	join: VoiceJoin,
	hooks: { turn(id: number, transcript: string, signal: AbortSignal): void; closed(): void; reaped(): void },
	startChild = launchChild,
): { reply(id: number, text: string): void; hangup(): void } | undefined {
	const { url, token, peer } = join;
	if (!isAbsolute(launch.executable) || !bounded(url, 2_048) || !bounded(token, 8_192) || !bounded(peer, 1_024)) return;
	try {
		const endpoint = new URL(url);
		if ((endpoint.protocol !== "https:" && endpoint.protocol !== "wss:") || endpoint.username || endpoint.password) return;
	} catch { return; }
	let child: VoiceChild;
	try { child = startChild(launch); } catch { return; }
	let closed = false;
	let ready = false;
	let current: { id: number; controller: AbortController; final: boolean; replied: boolean } | undefined;
	let partial = Buffer.alloc(0);

	const stop = (terminate = true) => {
		if (closed) return;
		closed = true;
		clearTimeout(readyDeadline);
		partial = Buffer.alloc(0);
		current?.controller.abort();
		if (terminate) {
			try { child.kill(); } catch { /* already gone */ }
		}
		hooks.closed();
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
			if (frame.type === "ready" && !ready) {
				ready = true;
				clearTimeout(readyDeadline);
				return;
			}
			if (!ready) return stop();
			const { id } = frame;
			if (typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0) return stop();
			if (frame.type === "start" && id > (current?.id ?? 0)) {
				const prior = current;
				current = { id, controller: new AbortController(), final: false, replied: false };
				prior?.controller.abort();
				return;
			}
			if (frame.type === "turn" && current && id < current.id) return;
			if (frame.type === "turn" && current?.id === id && !current.final && bounded(frame.text, MAX_VOICE_TRANSCRIPT)) {
				current.final = true;
				hooks.turn(id, frame.text.trim(), current.controller.signal);
				return;
			}
		} catch { /* protocol errors and raw child diagnostics stay private */ }
		stop();
	};

	const fail = () => stop();
	const readyDeadline = setTimeout(fail, 10_000).unref();
	child.on("error", fail);
	child.on("exit", () => stop(false));
	child.on("close", () => { stop(false); hooks.reaped(); });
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
	if (!write({ type: "join", url, token, peer })) stop();

	return {
		reply(id, text) {
			if (closed || current?.id !== id || !current.final || current.replied || !bounded(text, MAX_VOICE_REPLY)) return;
			current.replied = true;
			if (!write({ type: "reply", id, text })) stop();
		},
		hangup() {
			if (closed) return;
			write({ type: "hangup" }); // Best effort; only this child is then terminated.
			stop();
		},
	};
}
