import { spawn } from "node:child_process";
import { isAbsolute } from "node:path";
import type { MatrixVoiceMedia } from "./voice-pipeline.ts";
import type { TrustedLocalVoiceJoin } from "./voice-stdio.ts";

/** Private participant child; the only media process given the scoped join. */
export function matrixParticipant(python: string, script: string) {
	if (!isAbsolute(python) || !isAbsolute(script)) throw new Error("Unpinned participant");
	return (join: TrustedLocalVoiceJoin, generation: string, signal: AbortSignal, lead: string) => new Promise<MatrixVoiceMedia>((resolve, reject) => {
		signal.throwIfAborted();
		const child = spawn(python, ["-IB", script, "--trusted-local-sfu"], {
			cwd: "/", env: { HOME: "/nonexistent", OMP_NUM_THREADS: "1", OPENBLAS_NUM_THREADS: "1", CUDA_VISIBLE_DEVICES: "" },
			stdio: ["pipe", "pipe", "ignore"],
		});
		const unavailable = () => new Error("Matrix participant unavailable");
		let closed = false, ready = false, sequence = 0, cueReady = false;
		let changed: (() => void) | undefined;
		let sample: Parameters<MatrixVoiceMedia["listen"]>[1] | undefined;
		let pending: { turn: number; done(): void; reject(error: Error): void } | undefined;
		const exited = new Promise<boolean>(finish => child.once("close", code => { finish(code === 0); stop(); }));
		function stop() {
			if (closed) return;
			closed = true;
			signal.removeEventListener("abort", stop);
			pending?.reject(unavailable());
			child.stdin.end();
			if (!ready && child.pid && child.exitCode === null && child.signalCode === null) child.kill();
			const timeout = setTimeout(() => { if (child.pid && child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); }, 4000).unref();
			void exited.then(() => { clearTimeout(timeout); if (!ready) reject(unavailable()); });
			changed?.();
		}
		const write = (data: object) => {
			if (closed || signal.aborted || !child.stdin.write(`${JSON.stringify({ ...data, generation })}\n`)) stop();
		};
		function command(kind: string, turn: number, pcm = Buffer.alloc(0) as Buffer) {
			return new Promise<void>((done, fail) => {
				if (closed || pending) return fail(unavailable());
				const timeout = setTimeout(stop, 1900).unref();
				pending = { turn, done() { clearTimeout(timeout); done(); }, reject(err) { clearTimeout(timeout); fail(err); } };
				write({ kind, seq: ++sequence, turn, pcm: pcm.toString("base64") });
			});
		}
		// An opaque local handle represents the one SDK track pinned in the child.
		const track = Object.freeze({});
		let partial = "";
		child.stdout.setEncoding("utf8");
		child.stdout.on("data", (chunk: string) => {
			try {
				const lines = (partial + chunk).split("\n");
				partial = lines.pop() ?? "";
				if (partial.length > 8192) return stop();
				for (const line of lines) {
					if (closed || line.length > 8192) return stop();
					const frame = JSON.parse(line);
					if (frame.generation !== generation) return stop();
					if (!ready) {
						const { participantSid, publicationSid } = frame;
						if (frame.kind !== "ready" || frame.dtlsSrtp !== true || frame.room !== join.sfuRoom || frame.peer !== join.peer ||
							frame.lead !== lead || ![participantSid, publicationSid].every(id => typeof id === "string" && id.trim())) return stop();
						cueReady = frame.cue === true;
						ready = true;
						resolve({
							snapshot: () => ({ connected: !closed, dtlsSrtp: true, name: join.sfuRoom, localIdentity: lead,
								remote: [{ identity: join.peer, sid: participantSid, tracks: [{ sid: publicationSid, kind: "audio", source: "microphone", track }] }] }),
							listen(change, receive) { changed = change; sample = receive; write({ kind: "listen" }); },
							capture(turn, pcm, cancellation) { cancellation.throwIfAborted(); return command("audio", turn, pcm); },
							drain(turn, cancellation) { cancellation.throwIfAborted(); return command("drain", turn); },
							clear: turn => command("clear", turn),
							// Fire-and-forget bounded chime; only sent when the participant advertised the feature.
							readyCue: () => { if (cueReady) write({ kind: "cue" }); },
							async close() { stop(); if (!await exited) throw unavailable(); },
						});
					} else if (frame.kind === "mic" && sample) {
						const pcm = Buffer.from(frame.pcm, "base64");
						if (pcm.toString("base64") !== frame.pcm) return stop();
						sample({ generation, participantSid: frame.participantSid, publicationSid: frame.publicationSid,
							track, sequence: frame.sequence, source: "microphone", mixed: false, rate: 16000, channels: 1, pcm });
					} else if (frame.kind === "ack" && pending && frame.seq === sequence && frame.turn === pending.turn) {
						pending.done(); pending = undefined;
					} else return stop();
				}
			} catch { stop(); }
		});
		for (const stream of [child, child.stdin, child.stdout]) stream.on("error", stop);
		child.stdout.on("end", stop);
		signal.addEventListener("abort", stop, { once: true });
		write({ url: join.url, token: join.token, peer: join.peer, policy: join.policy, sfuRoom: join.sfuRoom, lead });
	});
}
