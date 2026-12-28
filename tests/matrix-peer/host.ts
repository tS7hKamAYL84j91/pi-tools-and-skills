import { createHash, X509Certificate } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { connect } from "node:tls";
import { once } from "node:events";
import assert from "node:assert/strict";

export const homeserver = "https://sfu.fixture.invalid:8444";
const origin = "https://web.fixture.invalid";
export async function fixtureBrowser(contexts: Array<{ close(): Promise<void> }>) {
	const ca = readFileSync("/ca.pem");
	const tls = connect({ host: "sfu.fixture.invalid", servername: "sfu.fixture.invalid", port: 8444, ca });
	await once(tls, "secureConnect");
	assert(tls.authorized);
	const leaf = new X509Certificate(tls.getPeerCertificate().raw);
	const spki = createHash("sha256").update(leaf.publicKey.export({ type: "spki", format: "der" })).digest("base64");
	tls.end();
	const { chromium } = createRequire("/app/browser.ts")("playwright");
	let roomSends = 0;
	async function launch(profile: string) {
		const context = await chromium.launchPersistentContext(profile, { executablePath: "/chrome/chrome-headless-shell",
			headless: true, args: [`--ignore-certificate-errors-spki-list=${spki}`], serviceWorkers: "block" });
		contexts.push(context);
		await context.grantPermissions(["local-network-access"], { origin });
		await context.route("**/*", (route: any) => {
			const url = new URL(route.request().url());
			if (url.pathname.includes("/send/")) roomSends++;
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
	return { launch, sends: () => roomSends };
}
