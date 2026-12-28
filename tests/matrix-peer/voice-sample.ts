export async function decodeVoice(bytes: Uint8Array) {
	function requireThat(ok: boolean) { if (!ok) throw Error("Unsupported voice sample"); }
	requireThat(bytes.length <= 256000 && new TextDecoder().decode(bytes.subarray(0, 4)) === "OggS");
	const audio = await new OfflineAudioContext(1, 16000, 16000).decodeAudioData(bytes.slice().buffer);
	requireThat(audio.sampleRate === 16000 && audio.numberOfChannels === 1 && audio.duration <= 10);
	const pcm = Int16Array.from(audio.getChannelData(0), v => Math.round(Math.max(-1, Math.min(1, v)) * 32767));
	return Array.from(pcm);
}
