// Offline LiveKit 2.26.3 boundary. Only an approved owner can inject a verified
// grant, expected publication IDs and a renderer that can discard buffered PCM.
function check(valid) {
	if (!valid) throw new Error("Desktop voice unavailable");
}

async function bounded(action) {
	let timer;
	try {
		await Promise.race([action(), new Promise((_, reject) => { timer = setTimeout(reject, 1500); })]);
	} finally { clearTimeout(timer); }
}

async function cleanup(action) {
	try { await bounded(action); return true; } catch { return false; }
}

export function createDesktopVoiceClient({ sdk, approvedOrigin, approvedUrl, roomName, peer, grant, media }) {
	const lifetime = new AbortController();
	const { signal } = lifetime;
	const used = new Set();
	const tracks = new WeakSet();
	const listeners = [];
	let room, mic, active, expiry, timer, stopping, authorized;
	let started = false, ready = false, generation = 0, epoch = 0;
	let clearing = Promise.resolve();
	function on(event, listener) {
		room.on(event, listener);
		listeners.push(() => room.off(event, listener));
	}
	function remote() {
		check(!signal.aborted && Date.now() < expiry && room.name === roomName &&
			room.remoteParticipants.size === 1 && room.remoteParticipants.get(peer)?.identity === peer);
		return room.remoteParticipants.get(peer);
	}
	function release() {
		epoch++;
		const previous = active;
		if (!previous) return clearing;
		active = undefined;
		previous.cancel.abort();
		clearing = (async () => {
			try {
				try { previous.pub.setSubscribed(false); }
				finally { await bounded(() => previous.sink.clear()); }
			} catch {
				void stop();
				throw new Error("Playback stop unconfirmed");
			}
		})();
		return clearing;
	}
	async function complete(turn) {
		const output = active;
		check(output?.attached && turn === generation && !output.finishing);
		output.finishing = true;
		try { await bounded(() => output.sink.drain()); }
		catch {
			if (active === output) void stop();
			throw new Error("Playback drain unconfirmed");
		}
		check(active === output && remote() === output.participant);
		await release();
		return turn;
	}
	function stop() {
		if (signal.aborted) return stopping;
		clearTimeout(timer);
		for (const off of listeners.splice(0)) off();
		lifetime.abort();
		stopping = Promise.all([cleanup(() => mic?.stop()), cleanup(release), cleanup(() => room?.disconnect())])
			.then(results => results.every(Boolean));
		return stopping;
	}
	async function play(turn, trackSid) {
		check(ready && !active && Number.isSafeInteger(turn) && turn > generation && typeof trackSid === "string" && trackSid && !used.has(trackSid));
		const before = epoch;
		await clearing;
		check(epoch === before);
		const participant = remote();
		const pub = participant.audioTrackPublications.get(trackSid);
		check(!active && turn > generation && !used.has(trackSid) && authorized(turn, trackSid) === true &&
			pub?.trackSid === trackSid && pub.kind === "audio" && pub.source === sdk.Track.Source.Microphone);
		const cancel = new AbortController();
		const output = { pub, participant, cancel, sink: media.createSink(), attached: false };
		active = output;
		generation = turn;
		used.add(trackSid);
		const event = sdk.RoomEvent.TrackSubscribed;
		try {
			const track = await new Promise((resolve, reject) => {
				const timeout = setTimeout(() => finish(), 5000);
				const aborted = () => finish();
				function finish(audio) {
					clearTimeout(timeout);
					room.off(event, subscribed);
					cancel.signal.removeEventListener("abort", aborted);
					if (audio) resolve(audio); else reject(new Error());
				}
				function subscribed(audio, publication, from) {
					if (publication === pub && from === participant && audio.kind === "audio" && audio === pub.track) finish(audio);
				}
				cancel.signal.addEventListener("abort", aborted, { once: true });
				room.on(event, subscribed);
				pub.setSubscribed(true);
			});
			check(active === output && remote() === participant && pub.isSubscribed && !tracks.has(track));
			tracks.add(track);
			await output.sink.attach(track, cancel.signal);
			check(active === output && remote() === participant);
			output.attached = true;
		} catch {
			await cleanup(() => output.sink.clear());
			if (active === output) await stop();
			throw new Error("Desktop playback unavailable");
		}
	}
	async function connect({ origin, deviceId, consent }) {
		check(!started && !signal.aborted);
		started = true;
		try {
			const target = new URL(approvedUrl);
			check(consent === true && typeof deviceId === "string" && deviceId.trim() && roomName && peer &&
				origin === approvedOrigin && new URL(origin).origin === origin && origin.startsWith("https://") &&
				(!globalThis.location || (globalThis.isSecureContext && globalThis.location.origin === origin)) &&
				target.protocol === "wss:" && !target.username && !target.password && !target.search && !target.hash);
			const access = await grant(signal);
			expiry = access.expiresAt;
			const remaining = expiry - Date.now();
			check(!signal.aborted && Number.isSafeInteger(expiry) && remaining > 0 && remaining <= 600000 &&
				access.url === approvedUrl && access.room === roomName && access.peer === peer && access.audioOnly === true &&
				typeof access.token === "string" && access.token.trim() && typeof access.authorized === "function");
			authorized = access.authorized;
			timer = setTimeout(stop, remaining);
			room = new sdk.Room();
			const ev = sdk.RoomEvent;
			for (const event of [ev.Disconnected, ev.Reconnecting, ev.SignalReconnecting, ev.ParticipantDisconnected, ev.ParticipantConnected]) on(event, stop);
			await room.connect(approvedUrl, access.token, { autoSubscribe: false });
			if (signal.aborted) { await cleanup(() => room.disconnect()); throw new Error(); }
			const participant = remote();
			const source = sdk.Track.Source.Microphone;
			on(ev.TrackUnpublished, pub => { if (pub === active?.pub) void stop(); });
			on(ev.TrackUnsubscribed, (_, pub) => { if (pub === active?.pub) void stop(); });
			room.localParticipant.setTrackSubscriptionPermissions(false, [{ participantIdentity: peer, allowAll: true }]);
			const local = await sdk.createLocalAudioTrack({ deviceId: { exact: deviceId }, echoCancellation: true, noiseSuppression: true });
			if (signal.aborted) { local.stop(); throw new Error(); }
			mic = local;
			check(remote() === participant);
			await room.localParticipant.publishTrack(mic, { source });
			check(remote() === participant);
			ready = true; // Pi can withhold any turn; never infer a playback ID from connection order.
		} catch {
			await stop();
			throw new Error("Desktop voice unavailable"); // SDK errors may contain access details.
		}
	}
	async function mute(muted = true) {
		try { remote(); check(mic && typeof muted === "boolean"); await (muted ? mic.mute() : mic.unmute()); remote(); }
		catch { await stop(); throw new Error("Microphone unavailable"); }
	}
	return { connect, play, complete, interrupt: release, mute, stop, signal };
}
