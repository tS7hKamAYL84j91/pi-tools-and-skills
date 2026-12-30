import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
	ExtensionAPI,
	ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { expect, test, vi } from "vitest";
import * as owner from "../voice-app/matrix-owner.ts";
import {
	installPhoneVoiceOwner,
	type PhoneOwnerOptions,
} from "../voice-app/phone-launcher.ts";

const caller = {
	sessionId: "fixture",
	roomId: "!private:example.invalid",
	operatorMxid: "@caller:example.invalid",
};
const model = {
	provider: "openai",
	api: "openai-responses",
	id: "fixture",
	baseUrl: "https://example.invalid",
	requestUrl: "https://example.invalid/responses",
};

function fixture() {
	const dir = mkdtempSync(join(tmpdir(), "phone-launcher-"));
	const node = join(dir, "node");
	const script = join(dir, "provider.ts");
	writeFileSync(node, "#!/usr/bin/env node\n");
	writeFileSync(script, "export {};\n");
	const digest = (p: string) =>
		createHash("sha256").update(readFileSync(p)).digest("hex");
	const digests = { node: digest(node), script: digest(script) };
	const opts: PhoneOwnerOptions = {
		...caller,
		workspace: dir,
		model,
		homeserver: "https://example.invalid",
		botMxid: "@bot:example.invalid",
		voiceDeviceId: "device",
		sfuUrl: "wss://sfu.invalid",
		leaseSocket: "/fixture/lease",
		operatorDeviceId: "device-1",
		authenticatedSpeech: { ...caller, policy: "matrix-jim-v1" },
		admission: { signal: new AbortController().signal, current: () => true },
		providerDigests: digests,
		participant: { node, script },
		liveProvider: { node, script, readApiKey: () => "key" },
		brokerDrained: async () => true,
		readAuthorization: async () => "token",
	};
	return { dir, node, script, digests, opts };
}

function piMock() {
	const hooks = new Map<
		string,
		Array<(event: object, context: ExtensionContext) => void>
	>();
	const pi = {
		on(name: string, fn: (event: object, context: ExtensionContext) => void) {
			hooks.set(name, [...(hooks.get(name) ?? []), fn]);
		},
		registerCommand() {},
		sendUserMessage: vi.fn(),
	} as unknown as ExtensionAPI;
	return { pi };
}

test("provider-only launcher registers only pinned provider fields and returns rollback controls", () => {
	const f = fixture();
	const spy = vi.spyOn(owner, "installMatrixVoiceOwner").mockReturnValue({
		status: () => ({}),
		disarm: () => {},
		unload: async () => true,
	} as unknown as ReturnType<typeof owner.installMatrixVoiceOwner>);
	try {
		const controls = installPhoneVoiceOwner(piMock().pi, f.opts);
		const opts = spy.mock.calls[0]?.[1];
		if (!opts) throw new Error("owner not invoked");
		expect(opts.piRequests).toBeUndefined();
		expect(opts.pipeline).toBeUndefined();
		expect(opts.liveProvider).toBeDefined();
		expect(opts.participant).toEqual({ node: f.node, script: f.script });
		expect(opts.autoListen).not.toBe(true);
		expect(opts.operatorDeviceId).toBe("device-1");
		expect(controls.status).toBeTypeOf("function");
		expect(controls.disarm).toBeTypeOf("function");
		expect(controls.unload).toBeTypeOf("function");
	} finally {
		spy.mockRestore();
		rmSync(f.dir, { recursive: true, force: true });
	}
});

test("fail closed on missing or mismatched pins, never registering", () => {
	const cases: Array<
		[string, (f: ReturnType<typeof fixture>) => Partial<PhoneOwnerOptions>]
	> = [
		["missing operatorDeviceId", () => ({ operatorDeviceId: "  " })],
		["missing authenticatedSpeech", () => ({ authenticatedSpeech: undefined })],
		[
			"mismatched speech authority",
			() => ({
				authenticatedSpeech: {
					...caller,
					policy: "matrix-jim-v1",
					sessionId: "other",
				},
			}),
		],
		["unpinned model", () => ({ model: { ...model, api: "wrong" } })],
		["http homeserver", () => ({ homeserver: "http://example.invalid" })],
		["non-wss sfu", () => ({ sfuUrl: "ws://sfu.invalid" })],
		[
			"python participant",
			(f) => ({
				participant: { node: f.node, script: f.script.replace(".ts", ".py") },
			}),
		],
		[
			"relative node",
			(f) => ({ participant: { node: "bin/node", script: f.script } }),
		],
		[
			"provider digest mismatch",
			(f) => ({ providerDigests: { ...f.digests, script: "0".repeat(64) } }),
		],
	];
	for (const [name, make] of cases) {
		const f = fixture();
		const spy = vi.spyOn(owner, "installMatrixVoiceOwner");
		try {
			expect(
				() =>
					installPhoneVoiceOwner(piMock().pi, {
						...f.opts,
						...make(f),
					} as PhoneOwnerOptions),
				name,
			).toThrow();
			expect(spy, name).not.toHaveBeenCalled();
		} finally {
			spy.mockRestore();
			rmSync(f.dir, { recursive: true, force: true });
		}
	}
});
