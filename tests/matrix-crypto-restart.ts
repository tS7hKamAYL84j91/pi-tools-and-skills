/** Offline capability gate, not a live login. Exit 2 means durable identity is unavailable. */
import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { writeSync } from "node:fs";
import { fileURLToPath } from "node:url";

async function probe(persistent: boolean, prefix: string) {
	globalThis.fetch = async () => { throw Error("Offline probe"); };
	const { createClient } = await import("matrix-js-sdk");
	const client = createClient({ baseUrl: "https://offline.invalid", userId: "@probe:offline.invalid", deviceId: "PROBE", fetchFn: globalThis.fetch });
	try {
		await client.initRustCrypto({ useIndexedDB: persistent, cryptoDatabasePrefix: prefix });
		const keys = await client.getCrypto()?.getOwnDeviceKeys();
		if (!keys?.ed25519 || !keys.curve25519) throw Error("No device identity");
		// Only the parent receives these transient equality markers. Never print key material.
		writeSync(3, [keys.ed25519, keys.curve25519].map(k => createHash("sha256").update(k).digest("hex")).join(":"));
	} catch (error) {
		if (!persistent || !(error instanceof Error) || !/indexed.?db/i.test(error.message)) throw error;
		writeSync(3, "no-indexeddb");
	} finally { client.stopClient(); }
}

function restart(mode: string, prefix: string) {
	const result = spawnSync(process.execPath, [fileURLToPath(import.meta.url), mode, prefix], {
		env: { HOME: "/nonexistent", PI_OFFLINE: "1" }, stdio: ["ignore", "ignore", "ignore", "pipe"], timeout: 15000,
	});
	const marker = result.output?.[3]?.toString();
	if (result.status !== 0 || !marker || !/^(no-indexeddb|[0-9a-f]{64}:[0-9a-f]{64})$/.test(marker)) throw Error("Restart probe inconclusive");
	return marker.split(":");
}

if (process.argv[2]) {
	probe(process.argv[2] === "persistent", process.argv[3]!).then(() => process.exit(0), () => process.exit(1));
} else {
	const prefix = `offline-only-${randomUUID()}`;
	for (const mode of ["memory", "persistent"]) {
		const first = restart(mode, prefix), second = restart(mode, prefix);
		if (first.length !== second.length) throw Error("Inconsistent restart probe");
		const stable = first.length === 2 && first.every((v, i) => v === second[i]);
		console.log(mode, first.length === 1 ? "IndexedDB unavailable" : `Ed25519 stable=${first[0] === second[0]}, Curve25519 stable=${first[1] === second[1]}`);
		if (mode === "persistent" && !stable) process.exitCode = 2;
	}
}
