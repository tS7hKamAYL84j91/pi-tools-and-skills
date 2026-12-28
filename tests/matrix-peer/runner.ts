// Run by the disposable fixture owner, never with live credentials. Print gates only.
import { createHash, randomBytes, randomUUID, X509Certificate } from "node:crypto";
import { readFileSync } from "node:fs";
import { request } from "node:https";
import { createRequire } from "node:module";
import { connect } from "node:tls";
import { once } from "node:events";
import { isDeepStrictEqual } from "node:util";
import assert from "node:assert/strict";

const homeserver = "https://sfu.fixture.invalid:8444", origin = "https://web.fixture.invalid";
type User = { username: string; userId: string; password: string };
let gate = "input";
const contexts: Array<{ close(): Promise<void> }> = [];
const timeout = setTimeout(() => { console.log(JSON.stringify({ gate, timeout: true })); process.exit(2); }, 150000);
function login(user: User, ca: Buffer) {
	return new Promise<{ userId: string; deviceId: string; accessToken: string; storageKey: number[] }>((resolve, reject) => {
		const req = request(homeserver + "/_matrix/client/v3/login", { ca, method: "POST", headers: { "Content-Type": "application/json" } }, res => {
			if (res.statusCode !== 200) { res.resume(); if (res.statusCode === 429) gate = "rate-limit"; reject(Error()); return; }
			let data = "";
			res.setEncoding("utf8").on("data", chunk => { data += chunk; if (data.length > 16384) res.destroy(Error()); });
			res.on("error", reject).on("end", () => {
				try {
					const { user_id, device_id, access_token } = JSON.parse(data);
					assert(user_id === user.userId && device_id && access_token);
					resolve({ userId: user_id, deviceId: device_id, accessToken: access_token, storageKey: [...randomBytes(32)] });
				} catch { reject(Error()); }
			});
		});
		req.on("error", reject).setTimeout(10000, () => req.destroy(Error()));
		req.end(JSON.stringify({ type: "m.login.password", identifier: { type: "m.id.user", user: user.username }, password: user.password }));
	});
}
async function run() {
	let input = "";
	for await (const chunk of process.stdin) { input += chunk; assert(input.length < 16384); }
	const { baseUrl, serverName, roomId, users } = JSON.parse(input) as { baseUrl: string; serverName: string; roomId: string; users: [User,User] };
	assert(baseUrl === homeserver && users.length === 2 && users[0].userId !== users[1].userId && roomId.startsWith("!") && users.every(u => u.userId.endsWith(":" + serverName)));
	gate = "tls";
	const ca = readFileSync("/ca.pem");
	const tls = connect({ host: "sfu.fixture.invalid", servername: "sfu.fixture.invalid", port: 8444, ca });
	await once(tls, "secureConnect");
	assert(tls.authorized);
	const leaf = new X509Certificate(tls.getPeerCertificate().raw);
	const spki = createHash("sha256").update(leaf.publicKey.export({ type: "spki", format: "der" })).digest("base64");
	tls.end();
	gate = "browser";
	const { chromium } = createRequire("/app/browser.ts")("playwright");
	async function launch(i: number) {
		const context = await chromium.launchPersistentContext(`/tmp/peer-${i}`, { executablePath: "/chrome/chrome-headless-shell",
			headless: true, args: [`--ignore-certificate-errors-spki-list=${spki}`], serviceWorkers: "block" });
		contexts.push(context);
		await context.grantPermissions(["local-network-access"], { origin });
		await context.route("**/*", (route: any) => {
			const url = new URL(route.request().url());
			if (url.origin === homeserver && url.pathname.startsWith("/_matrix/")) return route.continue();
			if (url.origin !== origin || !/^\/(assets\/[\w.-]+\.(js|wasm))?$/.test(url.pathname)) return route.abort();
			return route.fulfill({ path: "/harness/dist" + (url.pathname === "/" ? "/index.html" : url.pathname) });
		});
		const page = await context.newPage();
		await page.goto(origin, { timeout: 15000 });
		await page.waitForFunction(() => typeof (window as any).start === "function", undefined, { timeout: 10000 });
		return {
			start: (args: unknown[]) => page.evaluate((data: unknown[]) => (window as any).start(...data), args),
			call: (name: string, ...args: unknown[]) => page.evaluate(([method, params]: [string, unknown[]]) => (window as any).fixture[method](...params), [name, args]),
			close: async () => { await page.evaluate(() => (window as any).fixture.stop()); await context.close(); },
		};
	}
	let a = await launch(0), b = await launch(1);
	gate = "login";
	const left = [await login(users[0], ca), roomId, users[1].userId], right = [await login(users[1], ca), roomId, users[0].userId];
	gate = "initial-sync";
	const [alice, bob] = await Promise.all([a.start(left), b.start(right)]);
	gate = "single-device-before-trust";
	assert(!(await a.call("bind", bob)) && !(await b.call("bind", alice)));
	gate = "request";
	const tx = await a.call("initiate");
	gate = "accept";
	await b.call("accept", tx);
	gate = "compare";
	const [one, two] = await Promise.all([a.call("compare", true), b.call("compare", false)]);
	assert(Array.isArray(one) && one.length === 3 && isDeepStrictEqual(one, two));
	gate = "confirm";
	await Promise.all([a.call("confirm"), b.call("confirm")]);
	console.log(JSON.stringify({ sasVerified: true, devicesPerUser: 1 }));
	gate = "encrypted-send";
	const old = randomUUID(), id = await a.call("send", old);
	gate = "encrypted-receive";
	await b.call("receive", id, old);
	gate = "restart";
	await a.close(); await b.close();
	a = await launch(0); b = await launch(1);
	assert(isDeepStrictEqual(await a.start(left), alice) && isDeepStrictEqual(await b.start(right), bob));
	gate = "restored-trust";
	assert(await a.call("bind", bob) && await b.call("bind", alice));
	gate = "history";
	await b.call("receive", id, old);
	gate = "new-message";
	const fresh = randomUUID();
	await a.call("receive", await b.call("send", fresh), fresh);
	console.log(JSON.stringify({ coldRestart: true, keysStable: true, trustRestored: true, oldDecrypted: true, newDecrypted: true }));
}
try { await run(); }
catch { console.log(JSON.stringify({ gate, passed: false })); process.exitCode = 2; }
finally { await Promise.allSettled(contexts.map(c => c.close())); clearTimeout(timeout); }
