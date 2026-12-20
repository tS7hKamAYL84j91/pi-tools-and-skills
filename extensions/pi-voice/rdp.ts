import { isAbsolute } from "node:path";
import { piper, run } from "./local.js";

export interface RdpOutput {
	readonly piper: string;
	readonly model: string;
	readonly sinkSerial: number;
	readonly playbackSerial: number;
}

type ObjectInfo = { id: number; type: string; info: { props: Record<string, unknown>; [key: string]: unknown } };

function matchesId(value: unknown, id: number) {
	return Number.isSafeInteger(id) && id > 0 && (value === id || value === String(id));
}

// The name auto_null alone proves nothing. Pin both nodes and require only
// their two active monitor channels, including port ownership and direction.
function linked(graph: ObjectInfo[], target: RdpOutput) {
	const node = (serial: number, kind: string) => graph.find(item => item.type === "PipeWire:Interface:Node" &&
		matchesId(item.info?.props?.["object.serial"], serial) && item.info.props["media.class"] === kind);
	const sink = node(target.sinkSerial, "Audio/Sink");
	const playback = node(target.playbackSerial, "Stream/Input/Audio");
	if (!sink || !playback || sink.id === playback.id || sink.info.props["node.name"] !== "auto_null") return false;
	const links = graph.filter(item => item.type === "PipeWire:Interface:Link" &&
		(matchesId(item.info?.["output-node-id"], sink.id) || matchesId(item.info?.["input-node-id"], playback.id)));
	const port = (id: unknown) => graph.find(item => item.type === "PipeWire:Interface:Port" && matchesId(id, item.id))?.info?.props;
	return links.length === 2 && ["FL", "FR"].every(channel => links.some(({ info }) => {
		const from = port(info["output-port-id"]);
		const to = port(info["input-port-id"]);
		return info.state === "active" && matchesId(info["output-node-id"], sink.id) && matchesId(info["input-node-id"], playback.id) &&
			from?.["port.direction"] === "out" && matchesId(from["node.id"], sink.id) &&
			(from["port.monitor"] === true || from["port.monitor"] === "true") &&
			to?.["port.direction"] === "in" && matchesId(to["node.id"], playback.id) &&
			from["audio.channel"] === channel && to["audio.channel"] === channel;
	}));
}

export function rdpSpeaker(options: RdpOutput) {
	const target = Object.freeze({ ...options });
	if (!isAbsolute(target.piper) || !isAbsolute(target.model) || target.sinkSerial === target.playbackSerial ||
		![target.sinkSerial, target.playbackSerial].every(id => Number.isSafeInteger(id) && id > 0)) throw new Error("Invalid RDP voice binding");
	return async (text: string, signal: AbortSignal, current: () => boolean) => {
		const controller = new AbortController();
		const active = AbortSignal.any([controller.signal, signal]);
		const verify = async () => {
			const graph = await run("/usr/bin/pw-dump", ["--remote=pipewire-0", "-N"], Buffer.alloc(0), 4 * 1024 * 1024,
				AbortSignal.any([active, AbortSignal.timeout(1500)]));
			if (active.aborted || !current() || !linked(JSON.parse(graph.toString()), target)) throw new Error("RDP route unavailable");
		};
		await verify();
		const pcm = await piper(target.piper, target.model, text, active);
		if (!pcm.length || pcm.length % 2 || !current()) throw new Error("RDP audio unavailable");
		await verify();
		let timer: NodeJS.Timeout | undefined;
		const watch = () => {
			timer = setTimeout(() => { void verify().then(watch, () => controller.abort()); }, 500).unref();
		};
		watch();
		try {
			await run("/usr/bin/pw-play", ["--remote=pipewire-0", `--target=${target.sinkSerial}`,
				'--properties={"node.dont-fallback":true,"node.dont-reconnect":true,"node.dont-move":true,"node.follow-default-target":false}', "--rate=22050", "--channels=1", "--format=s16", "-"], pcm, 0, active);
		} finally {
			controller.abort();
			clearTimeout(timer);
		}
	};
}
