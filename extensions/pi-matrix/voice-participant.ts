import { spawn } from "node:child_process";
import { isAbsolute } from "node:path";
import { attachBoundedLineReader, decodeCanonicalBase64, spawnIsolatedPython } from "./primitives.ts";
import type { MatrixVoiceMedia } from "./voice-pipeline.ts";
import type { TrustedLocalVoiceJoin } from "./voice-stdio.ts";

/** Private participant child; the only media process given the scoped join. */
export function matrixParticipant(launch: { node: string; script: string } | { python: string; script: string }) {
	const { script } = launch;
	const executable = "node" in launch ? launch.node : launch.python;
	if (!isAbsolute(executable) || !isAbsolute(script) || ("node" in launch && !script.endsWith(".ts"))) throw new Error("Unpinned participant");
	return (join: TrustedLocalVoiceJoin, generation: string, signal: AbortSignal, lead: string) => new Promise<MatrixVoiceMedia>((resolve, reject) => {
		signal.throwIfAborted();
		const child = "node" in launch
			? spawn(executable, [script, "--trusted-local-sfu"], { cwd: "/", env: {}, stdio: ["pipe", "pipe", "ignore"] })
			: spawnIsolatedPython(executable, ["-IB", script, "--trusted-local-sfu"]);
		const unavailable = () => new Error("Matrix participant unavailable");
		let closed = false, ready = false, sequence = 0, cueReady = false, lastTurn = 1;
		let changed: (() => void) | undefined;
		let sample: Parameters<MatrixVoiceMedia["listen"]>[1] | undefined;
		let pending: { turn: number; done(): void; reject(error: Error): void } | undefined;
		let closeReader = () => {};
		const exited = new Promise<boolean>((finish) => child.once("close", (code) => { finish(code === 0); stop(); }));
		const alive = () => Boolean(child.pid && child.exitCode === null && child.signalCode === null);

		function stop() {
			if (closed) return;
			closed = true;
			closeReader();
			signal.removeEventListener("abort", stop);
			pending?.reject(unavailable());
			child.stdin.end();
			if (!ready && alive()) child.kill();
			const timeout = setTimeout(() => { if (alive()) child.kill("SIGKILL"); }, 4000).unref();
			void exited.then(() => { clearTimeout(timeout); if (!ready) reject(unavailable()); });
			changed?.();
		}
		const write = (data: object) => {
			if (closed || signal.aborted || !child.stdin.write(`${JSON.stringify({ ...data, generation })}\n`)) stop();
		};
		function command(kind: string, turn: number, pcm: Buffer = Buffer.alloc(0)) {
			return new Promise<void>((done, fail) => {
				if (closed || pending) return fail(unavailable());
				const timeout = setTimeout(stop, 1900).unref();
				pending = { turn, done() { clearTimeout(timeout); done(); }, reject(err) { clearTimeout(timeout); fail(err); } };
				lastTurn = turn;
				write({ kind, seq: ++sequence, turn, ...(["failure", "hold", "resume"].includes(kind) ? {} : { pcm: pcm.toString("base64") }) });
			});
		}

		const track = Object.freeze({});
		closeReader = attachBoundedLineReader(child.stdout, 8192, (raw) => {
			try {
				const frame = JSON.parse(raw.toString("utf8"));
				if (frame.generation !== generation) return stop();
				if (!ready) {
					const { participantSid, publicationSid } = frame;
					if (frame.kind !== "ready" || frame.dtlsSrtp !== true || frame.room !== join.sfuRoom || frame.peer !== join.peer
						|| frame.lead !== lead || ![participantSid, publicationSid].every((id) => typeof id === "string" && id.trim())) return stop();
					cueReady = frame.cue === true;
					ready = true;
					resolve({
						snapshot: () => ({
							connected: !closed, dtlsSrtp: true, name: join.sfuRoom, localIdentity: lead,
							remote: [{ identity: join.peer, sid: participantSid, tracks: [{ sid: publicationSid, kind: "audio", source: "microphone", track }] }],
						}),
						listen(change, receive) { changed = change; sample = receive; write({ kind: "listen" }); },
						capture(turn, pcm, cancel) { cancel.throwIfAborted(); return command("audio", turn, pcm); },
						drain(turn, cancel) { cancel.throwIfAborted(); return command("drain", turn); },
						clear: (turn) => command("clear", turn),
						readyCue: () => { if (cueReady) write({ kind: "cue" }); },
						setHeld: frame.hold === true && "node" in launch ? held => command(held ? "hold" : "resume", lastTurn) : undefined,
						failureCue: frame.failureCue === true && "node" in launch ? () => command("failure", 1) : undefined,
						async close() { stop(); if (!await exited) throw unavailable(); },
					});
				} else if (frame.kind === "mic" && sample) {
					const pcm = decodeCanonicalBase64(frame.pcm);
					if (!pcm) return stop();
					sample({
						generation, participantSid: frame.participantSid, publicationSid: frame.publicationSid,
						track, sequence: frame.sequence, source: "microphone", mixed: false, rate: 16000, channels: 1, pcm,
					});
				} else if (frame.kind === "ack" && pending && frame.seq === sequence && frame.turn === pending.turn) {
					pending.done(); pending = undefined;
				} else stop();
			} catch { stop(); }
		}, stop);

		for (const stream of [child, child.stdin, child.stdout]) stream.on("error", stop);
		child.stdout.on("end", stop);
		signal.addEventListener("abort", stop, { once: true });
		write({ url: join.url, token: join.token, peer: join.peer, policy: join.policy, sfuRoom: join.sfuRoom, lead });
	});
}
