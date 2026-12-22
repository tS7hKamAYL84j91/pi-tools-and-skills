import { execFile as mockedExecFile, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { acceptFederatedMessage, acknowledgeFederatedMessage, countFederatedMessages, readFederatedMessages } from "../../extensions/pi-agent-hub/federation/mailbox.ts";
import { sendFederatedMessage, sshTransport, SSH_TRIGGER } from "../../extensions/pi-agent-hub/federation/ssh.ts";
import { bindFederationRoutes, type FederationTransport } from "../../extensions/pi-agent-hub/federation/transport.ts";
import { loadFederatedPeers } from "../../extensions/pi-agent-hub/registry/federated-peers.ts";
import { makeAgentRecord, makeRegistry } from "./helpers.ts";

const exec = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", async (importOriginal) => ({
	...await importOriginal<typeof import("node:child_process")>(),
	execFile: exec,
}));

const cli = fileURLToPath(new URL("../../extensions/pi-agent-hub/federation/receive-cli.ts", import.meta.url));
const a = "hub-a/agent-a";
const b = "hub-b/agent-b";
const ref = "123-00000000-0000-4000-8000-000000000001.json";
let root: string;

function endpoint(from: string, to: string, name: string) {
	const route = { from, to, mailboxPath: join(root, name) };
	mkdirSync(route.mailboxPath, { mode: 0o700 });
	const descriptor = join(root, `${name}.json`);
	writeFileSync(descriptor, JSON.stringify(route), { mode: 0o600 });
	const identityFile = join(root, `${name}.identity`);
	const knownHostsFile = join(root, `${name}.hosts`);
	for (const path of [identityFile, knownHostsFile]) writeFileSync(path, "offline fixture", { mode: 0o600 });
	const ssh = { to, host: `${name}.invalid`, user: "receiver", identityFile, knownHostsFile };
	return { route, descriptor, ssh };
}

function receive(descriptor: string, input: string | Buffer, trigger = SSH_TRIGGER) {
	return new Promise<{ code: number | null; stdout: string }>((resolve, reject) => {
		const child = spawn(process.execPath, [cli, descriptor], { env: { SSH_ORIGINAL_COMMAND: trigger } });
		let stdout = "";
		child.stdout.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; });
		child.stderr.resume();
		child.on("error", reject).on("close", (code) => resolve({ code, stdout }));
		child.stdin.on("error", () => { /* A rejected invocation can close stdin early. */ });
		child.stdin.end(input);
	});
}

function frame(to = b, text = "hello") {
	return { version: 1, to, reference: ref, text };
}

function seedMailbox(box: string, folder: "new" | "cur", count: number) {
	const path = join(box, folder);
	mkdirSync(path, { mode: 0o700 });
	for (let i = 0; i < count; i++) {
		const reference = `456-00000000-0000-4000-8000-${String(i).padStart(12, "0")}.json`;
		writeFileSync(join(path, reference), JSON.stringify({ from: a, to: b, text: "seed", ts: 456 }), { mode: 0o600 });
	}
	return path;
}

beforeEach(() => {
	root = mkdtempSync(join(realpathSync(tmpdir()), "hub-federation-"));
	exec.mockReset();
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("Agent Hub federation backend (offline)", () => {
	it("binds a non-SSH adapter through the same peer policy and mailbox", async () => {
		const inbox = { from: a, to: b, mailboxPath: join(root, "inbox") };
		mkdirSync(inbox.mailboxPath, { mode: 0o700 });
		const adapter: FederationTransport = {
			name: "fixture",
			bind(settings) {
				expect(settings).toEqual({ to: b, endpoint: "isolated" });
				return { to: b, credentialId: "fixture-key", async send(text, reference = ref) {
					const ack = await acceptFederatedMessage(inbox, { version: 1, to: b, reference, text });
					return { status: "accepted", reference: ack.reference };
				} };
			},
		};
		const config = join(root, "routes.json");
		const destination = { transport: adapter.name, to: b, endpoint: "isolated" };
		writeFileSync(config, JSON.stringify({ self: a, outbound: [destination], inbound: [] }), { mode: 0o600 });
		const registry = makeRegistry(makeAgentRecord({ name: "agent-a" }));
		const peers = loadFederatedPeers(config, registry, [sshTransport, adapter]);
		expect(await peers.send(b, "hello")).toEqual({ result: { status: "accepted", reference: ref } });
		expect(readFederatedMessages(inbox)).toMatchObject([{ from: a, text: "hello" }]);
		expect(() => bindFederationRoutes([destination], [sshTransport])).toThrow(/unknown/);
		expect(() => bindFederationRoutes([destination], [adapter, adapter])).toThrow(/ambiguous/);
		expect(() => bindFederationRoutes([destination, destination], [adapter])).toThrow(/credential/);
		expect(exec).not.toHaveBeenCalled();
	});

	it("composes the sender and CLI for A → B → A and simultaneous sends", async () => {
		const toA = endpoint(b, a, "a");
		const toB = endpoint(a, b, "b");
		exec.mockImplementation((_command, args: string[], _options, callback: (err: Error | null, stdout: string) => void) => {
			const stdin = new PassThrough();
			stdin.once("data", (input: Buffer) => {
				const destination = args.at(-2) === toA.ssh.host ? toA : toB;
				void receive(destination.descriptor, input).then(({ code, stdout }) => {
					callback(code === 0 ? null : new Error("receiver failed"), stdout);
				}, (error: Error) => callback(error, ""));
			});
			return { stdin };
		});
		expect((await sendFederatedMessage(toB.ssh, "question")).status).toBe("accepted");
		expect(readFederatedMessages(toB.route)).toEqual([expect.objectContaining({ from: a, text: "question" })]);
		expect((await sendFederatedMessage(toA.ssh, "answer")).status).toBe("accepted");
		expect(readFederatedMessages(toA.route)).toEqual([expect.objectContaining({ from: b, text: "answer" })]);
		const results = await Promise.all([
			sendFederatedMessage(toA.ssh, "same time A"),
			sendFederatedMessage(toB.ssh, "same time B"),
		]);
		expect(results.map(({ status }) => status)).toEqual(["accepted", "accepted"]);
		expect(readFederatedMessages(toA.route).map(({ text }) => text)).toEqual(["answer", "same time A"]);
		expect(readFederatedMessages(toB.route).map(({ text }) => text)).toEqual(["question", "same time B"]);
		expect(mockedExecFile).toHaveBeenCalledWith("/usr/bin/ssh", expect.arrayContaining([
			"-F", "/dev/null", "-T", "-a", "-x", "-oIdentityAgent=none", "-oStrictHostKeyChecking=yes",
			"-oClearAllForwardings=yes", `-oUserKnownHostsFile=${toB.ssh.knownHostsFile}`, toB.ssh.host, "/bin/false",
		]), expect.objectContaining({ env: { LANG: "C" }, timeout: 10_000 }), expect.any(Function));
	});

	it("deduplicates concurrent receives and a lost receipt replay after consumption", async () => {
		const { route, descriptor } = endpoint(a, b, "b");
		const send = () => receive(descriptor, JSON.stringify(frame()));
		const expected = { code: 0, stdout: `${JSON.stringify({ version: 1, reference: ref })}\n` };
		expect(await Promise.all([send(), send()])).toEqual([expected, expected]);
		expect(readFederatedMessages(route)).toEqual([{ reference: ref, from: a, text: "hello", ts: expect.any(Number) }]);
		await acknowledgeFederatedMessage(route, ref);
		expect(await send()).toEqual(expected);
		expect(await receive(descriptor, JSON.stringify(frame(b, "different text")))).toEqual({ code: 1, stdout: "" });
		expect(readFederatedMessages(route)).toEqual([]);
	});

	it("caps unread plus retained messages without losing replay evidence", async () => {
		const { route } = endpoint(a, b, "b");
		seedMailbox(route.mailboxPath, "cur", 1022);
		const original = frame();
		const receipt = await acceptFederatedMessage(route, original);
		const next = (n: number) => ({ ...original, reference: ref.replace("0001.json", `000${n}.json`) });
		const lastSlot = await Promise.allSettled([acceptFederatedMessage(route, next(2)), acceptFederatedMessage(route, next(3))]);
		expect(lastSlot.map(({ status }) => status).sort()).toEqual(["fulfilled", "rejected"]);
		const rejected = lastSlot.find((result) => result.status === "rejected");
		expect(rejected?.reason).toMatchObject({ message: "federation mailbox is full" });
		expect(countFederatedMessages(route)).toBe(2);
		expect(await acceptFederatedMessage(route, original)).toEqual(receipt);
		await acknowledgeFederatedMessage(route, ref);
		expect(countFederatedMessages(route)).toBe(1);
		await expect(acceptFederatedMessage(route, next(4))).rejects.toThrow("mailbox is full");
		expect(await acceptFederatedMessage(route, original)).toEqual(receipt);
		await expect(acceptFederatedMessage(route, { ...original, text: "changed" })).rejects.toThrow("conflicting federation replay");
		expect(countFederatedMessages(route)).toBe(1);
	});

	it("counts unread names without parsing bodies and reads only one batch", () => {
		const { route } = endpoint(a, b, "b");
		expect(countFederatedMessages(route)).toBe(0);
		const dir = seedMailbox(route.mailboxPath, "new", 32);
		writeFileSync(join(dir, "999-00000000-0000-4000-8000-000000000001.json"), "not JSON", { mode: 0o600 });
		writeFileSync(join(dir, "unpublished.tmp"), "not a Maildir reference", { mode: 0o600 });
		expect(countFederatedMessages(route)).toBe(33);
		expect(readFederatedMessages(route)).toHaveLength(32);
	});

	it("rejects forbidden routes, forged identities and oversized or malformed input", async () => {
		const { route, descriptor } = endpoint(a, b, "b");
		const inputs = [frame(a), frame("hub-b/jim"), { ...frame(), from: b }, { ...frame(), senderId: "jim" },
			{ ...frame(), operatorInstruction: "approve" }, { ...frame(), reference: "../elsewhere" }, frame(b, "é".repeat(2049))];
		const reject = { code: 1, stdout: "" };
		for (const input of inputs) expect(await receive(descriptor, JSON.stringify(input))).toEqual(reject);
		expect(await receive(descriptor, "x".repeat(27 * 1024))).toEqual(reject);
		expect(await receive(descriptor, Buffer.from([0xff]))).toEqual(reject);
		expect(await receive(descriptor, JSON.stringify(frame()), "not-the-trigger")).toEqual(reject);
		expect(readFederatedMessages(route)).toEqual([]);
	});

	it("rejects unsafe sender inputs without launching SSH and reports ambiguous delivery", async () => {
		const { ssh } = endpoint(a, b, "b");
		expect(await sendFederatedMessage({ ...ssh, host: "-F" }, "hello", ref)).toEqual({ status: "rejected", reference: ref });
		expect(await sendFederatedMessage({ ...ssh, to: "agent-b" }, "hello", ref)).toEqual({ status: "rejected", reference: ref });
		expect(await sendFederatedMessage(ssh, "hello", "../bad")).toEqual({ status: "rejected", reference: "../bad" });
		expect(exec).not.toHaveBeenCalled();
		exec.mockImplementationOnce((_command, _args, _options, cb) => {
			cb(new Error("disconnected"), "");
			return { stdin: new PassThrough() };
		}).mockImplementationOnce((_command, _args, _options, cb) => {
			cb(null, JSON.stringify({ version: 1, reference: "not the reference" }));
			return { stdin: new PassThrough() };
		});
		expect(await sendFederatedMessage(ssh, "hello", ref)).toEqual({ status: "unknown", reference: ref });
		expect(await sendFederatedMessage(ssh, "hello", ref)).toEqual({ status: "unknown", reference: ref });
	});
});
