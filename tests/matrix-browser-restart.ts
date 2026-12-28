/** Disposable Linux arm64 probe. Installed browser/runtime only; no network or personal profile. */
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { randomBytes } from "node:crypto";
import assert from "node:assert/strict";

async function inside() {
	const { chromium } = createRequire(import.meta.url)("playwright");
	const storeKey = [...randomBytes(32)];
	async function run(profile: string) {
		const context = await chromium.launchPersistentContext(profile, { executablePath: "/chrome/chrome-headless-shell", headless: true });
		try {
			const page = await context.newPage();
			await page.route("**/*", (route: { request(): { url(): string }; abort(): unknown; fulfill(o: object): unknown }) => {
				const url = new URL(route.request().url());
				if (url.origin !== "https://offline.invalid" || !/^\/(assets\/[\w.-]+\.(js|wasm))?$/.test(url.pathname)) return route.abort();
				return route.fulfill({ path: "/bundle" + (url.pathname === "/" ? "/index.html" : url.pathname) });
			});
			await page.addInitScript((key: number[]) => Object.assign(window, { storeKey: key }), storeKey);
			await page.goto("https://offline.invalid/", { timeout: 15000 });
			await page.waitForFunction(() => document.title === "done", undefined, { timeout: 15000 });
			const marker: string = await page.locator("body").textContent();
			assert(/^[a-f0-9]{64}:[a-f0-9]{64}$/.test(marker));
			return marker.split(":");
		} finally { await context.close(); }
	}
	const first = await run("/tmp/first"), restart = await run("/tmp/first"), control = await run("/tmp/control");
	assert(first.every((marker, i) => marker === restart[i] && marker !== control[i]));
	console.log("Chromium: both identity keys stable after cold restart; both distinct in fresh profile. No peer verification tested.");
}

async function outside() {
	const { build } = await import("vite");
	const root = mkdtempSync(join(process.cwd(), "matrix-browser-probe-"));
	try {
		writeFileSync(join(root, "index.html"), '<!doctype html><body><script type="module" src="./probe.ts"></script></body>');
		writeFileSync(join(root, "probe.ts"), `import { createClient } from 'matrix-js-sdk';
const client = createClient({baseUrl:location.origin,userId:'@probe:offline.invalid',deviceId:'PROBE',fetchFn:async()=>{throw Error('offline')}});
await client.initRustCrypto({useIndexedDB:true,cryptoDatabasePrefix:'offline-identity',storageKey:new Uint8Array(window.storeKey)});
const {ed25519,curve25519} = await client.getCrypto().getOwnDeviceKeys();
if(!ed25519 || !curve25519) throw Error();
const fingerprint = async key => [...new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(key)))].map(n=>n.toString(16).padStart(2,'0')).join('');
document.body.textContent = (await fingerprint(ed25519))+':'+(await fingerprint(curve25519));
client.stopClient();document.title='done';`);
		await build({ root, base: "./", envDir: false, configFile: false, publicDir: false, logLevel: "silent", build: { target: "esnext", minify: false } });
		const chrome = process.env.MATRIX_TEST_CHROME_DIR!, modules = process.env.MATRIX_TEST_PLAYWRIGHT_MODULES!;
		const mounts: string[] = [];
		function ro(src: string, dest: string) { mounts.push("--mount", `type=bind,src=${realpathSync(src)},dst=${dest},readonly`); }
		ro(join(root, "dist"), "/bundle"); ro(import.meta.filename, "/app/probe.ts");
		ro(process.execPath, "/node"); ro(chrome, "/chrome");
		for (const p of ["playwright", "playwright-core"]) ro(join(modules, p), `/app/node_modules/${p}`);
		for (const p of ["/etc/fonts", "/usr/share/fonts", "/usr/share/fontconfig", "/lib/ld-linux-aarch64.so.1"]) ro(p, p);
		const libs = new Set<string>();
		for (const bin of [join(chrome, "chrome-headless-shell"), process.execPath]) {
			const result = spawnSync("ldd", [bin], { encoding: "utf8" });
			assert(result.status === 0);
			for (const match of result.stdout.matchAll(/=> (\/[^ ]+) \(/g)) libs.add(match[1]!);
		}
		for (const lib of libs) ro(lib, `/deps/${basename(lib)}`);
		const result = spawnSync("docker", ["run", "--rm", "--pull=never", "--network=none", "--read-only", "--cap-drop=ALL", "--security-opt=no-new-privileges",
			"--user", `${process.getuid!()}:${process.getgid!()}`, "--memory=2g", "--pids-limit=300", "--tmpfs", "/tmp:rw,nosuid,nodev,size=768m", "--shm-size=256m",
			"-e", "HOME=/tmp", "-e", "LD_LIBRARY_PATH=/deps", ...mounts, "--entrypoint", "/node",
			"sha256:845859dd67543d47d895f3242ff62bdcd7ccb8e9b8e4f15e50f9fc1e0530686c", "/app/probe.ts", "inside"],
			{ env: { PATH: process.env.PATH, HOME: "/nonexistent", DOCKER_CONFIG: "/nonexistent" }, encoding: "utf8", timeout: 90000 });
		if (result.status !== 0) throw Error("Isolated browser failed");
		assert(result.stdout.startsWith("Chromium: both identity keys stable"));
		console.log("Browser restart: both keys stable; fresh profile control distinct. No peer verification tested.");
	} finally { rmSync(root, { recursive: true, force: true }); }
}
try { if (process.argv[2] === "inside") await inside(); else await outside(); }
catch { console.error("Browser persistence probe inconclusive"); process.exitCode = 2; }
