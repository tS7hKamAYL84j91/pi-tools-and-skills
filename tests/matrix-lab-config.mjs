// Opt-in harness for Q's isolated --exec test container only. Never echo the descriptor.
import { createHook } from "node:async_hooks";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { registerHooks } from "node:module";
import { setTimeout as wait } from "node:timers/promises";

const host = "e2e-matrix.fixture.ts.net";
const homeserver = `https://${host}`;
const sfu = `wss://${host}:8443`;
const descriptor = "/lab/lab-env.json";

function check(ok) {
	if (!ok) throw new Error("Synthetic Matrix lab mounts and opt-in required");
}

export function isLabRtcDeadline(stack) {
	const sleep = /\bsleep .*matrix-js-sdk\/(?:lib\/utils\.js|src\/utils\.ts):/.test(stack) &&
		/\bstartWithJoin .*matrix-js-sdk\/(?:lib|src)\/matrixrtc\/MembershipManagerActionScheduler\.(?:js|ts):/.test(stack);
	return sleep || /MembershipManager\.leave .*matrix-js-sdk\/(?:lib|src)\/matrixrtc\/MembershipManager\.(?:js|ts):/.test(stack);
}

export async function loadMatrixLab() {
	check(process.env.PI_MATRIX_LAB_ONLY === "1" && process.env.HOME === "/nonexistent" &&
		process.env.NODE_EXTRA_CA_CERTS === "/lab/ca.pem" && process.env.SSL_CERT_FILE === "/lab/ca.pem" &&
		process.env.NODE_TLS_REJECT_UNAUTHORIZED === undefined && process.getuid?.() > 0);
	const file = await open(descriptor, constants.O_RDONLY | constants.O_NOFOLLOW);
	let lab;
	try {
		const st = await file.stat();
		check(st.isFile() && st.size > 0 && st.size <= 16384 && st.uid === process.getuid?.() && (st.mode & 0o777) === 0o600);
		// Bound the read itself even if a mounted descriptor changes during startup.
		const bytes = Buffer.alloc(16385);
		const { bytesRead } = await file.read(bytes, 0, bytes.length, 0);
		check(bytesRead === st.size);
		lab = JSON.parse(bytes.subarray(0, bytesRead).toString("utf8"));
	} finally { await file.close(); }
	check(lab?.host === host && lab.homeserver === homeserver && lab.sfu_url === sfu &&
		/^coas-e2e-lab-[\w-]+$/.test(lab.network) && typeof lab.room_id === "string" && /^![^\s]{1,255}$/.test(lab.room_id));
	const parties = [["caller", "lab-caller"], ["lead_text", "lab-lead"], ["lead_voice", "lab-lead"], ["outsider", "lab-outsider"]];
	const identities = Object.fromEntries(parties.map(([name, user]) => {
		const { user_id, device_id, access_token } = lab[name];
		check(typeof user_id === "string" && user_id.startsWith(`@${user}:`) &&
			/^[A-Za-z0-9._-]+$/.test(user_id.slice(user.length + 2)) &&
			typeof device_id === "string" && /^[\w-]{1,128}$/.test(device_id) &&
			typeof access_token === "string" && /^[\w.~-]{1,4096}$/.test(access_token));
		return [name, Object.freeze({ user_id, device_id, access_token })];
	}));
	check(identities.lead_text.user_id === identities.lead_voice.user_id && identities.lead_text.device_id !== identities.lead_voice.device_id);
	const domain = identities.caller.user_id.split(":").at(-1);
	check(Object.values(identities).every(identity => identity.user_id.endsWith(`:${domain}`)) &&
		new Set(Object.values(identities).map(identity => identity.access_token)).size === parties.length);
	const timers = new Map();
	const hook = createHook({
		init(id, type, _trigger, timer) {
			if (type !== "Timeout") return;
			const stack = new Error().stack ?? "";
			const deadline = /timeoutSignal .*matrix-js-sdk\/(?:lib\/http-api\/utils\.js|src\/http-api\/utils\.ts):/.test(stack);
			const site = stack.match(/matrix-js-sdk\/(?:lib|src)\/((?:matrixrtc|http-api)\/[A-Za-z]+|(?:sync|client|scheduler|utils))\.(?:js|ts):(\d+)/);
			const family = deadline ? "sdk-deadline" : site ? `sdk/${site[1]}:${site[2]}`
				: /matrix-js-sdk\/(?:lib|src)\//.test(stack) ? "sdk-other"
				: stack.includes("undici") ? "http" : "other";
			timers.set(id, { timer, family, rtcDeadline: isLabRtcDeadline(stack) });
		},
		destroy(id) { timers.delete(id); },
	}).enable();
	const fetchLab = globalThis.fetch;
	let requests = 0, pending = 0;
	globalThis.fetch = async (input, init) => {
		const url = new URL(input instanceof Request ? input.url : String(input));
		check(url.origin === homeserver && !url.username && !url.password && url.pathname.startsWith("/_matrix/"));
		requests++;
		pending++;
		try { return await fetchLab(input, { ...init, redirect: "error" }); }
		finally { pending--; }
	};
	registerHooks({ resolve(specifier, context, next) {
		return next(context.parentURL?.endsWith(".ts") && specifier.startsWith(".") && specifier.endsWith(".js")
			? `${specifier.slice(0, -3)}.ts` : specifier, context);
	} });
	return Object.freeze({ ...identities, homeserver, sfu_url: sfu, room_id: lab.room_id,
		lease_socket: "/broker/leases.sock", directory: "/fixtures", async finish({ rtcClosed = false } = {}) {
			const count = requests;
			let quiescent = false;
			try {
				await wait(300); // Give in-flight sync cancellations time to settle.
				check(count === requests && pending === 0);
				quiescent = true;
			} finally {
				// RTC Promise.race sleep and leave watchdogs outlive a completed SDK leave.
				// Ignore them only after the test owner independently proved drain and unload.
				for (const { timer, family, rtcDeadline } of timers.values()) {
					if (family === "sdk-deadline" || (quiescent && rtcClosed && rtcDeadline)) timer.unref();
				}
				setTimeout(() => {
					const referenced = {};
					for (const { timer, family } of timers.values()) {
						if (!timer.hasRef()) continue;
						const ms = timer._idleTimeout;
						const label = Number.isSafeInteger(ms) && ms > 0 ? `${family}/${ms}ms` : family;
						referenced[label] = (referenced[label] ?? 0) + 1;
					}
					const resources = process.getActiveResourcesInfo();
					console.error("Synthetic lab handles remain:", JSON.stringify({ referenced, resources }));
					hook.disable();
					timers.clear();
				}, 1500).unref();
			}
		} });
}
