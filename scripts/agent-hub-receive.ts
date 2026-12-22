import { lstatSync, readFileSync } from "node:fs";
import { isAbsolute } from "node:path";
import { addAbortSignal } from "node:stream";
import { assertPrivateFileForRead } from "../lib/private-local-mode.ts";
import { acceptFederatedMessage, parseInboundFederationRoute } from "../extensions/pi-agent-hub/federation/mailbox.ts";
import { MAX_FRAME_BYTES } from "../lib/transports/federation/protocol.ts";
import { SSH_TRIGGER } from "../lib/transports/federation/ssh.ts";

async function main() {
	const [descriptor] = process.argv.slice(2);
	if (process.argv.length !== 3 || !descriptor || !isAbsolute(descriptor) || process.env.SSH_ORIGINAL_COMMAND !== SSH_TRIGGER) {
		throw new Error("invalid federation invocation");
	}
	assertPrivateFileForRead(descriptor);
	const stat = lstatSync(descriptor);
	if (stat.uid !== process.getuid?.() || stat.size > 4096) throw new Error("invalid federation descriptor");
	const route = parseInboundFederationRoute(JSON.parse(readFileSync(descriptor, "utf8")));

	const chunks: Buffer[] = [];
	let bytes = 0;
	for await (const chunk of addAbortSignal(AbortSignal.timeout(5000), process.stdin)) {
		const buffer = Buffer.from(chunk as Uint8Array);
		bytes += buffer.length;
		if (bytes > MAX_FRAME_BYTES) throw new Error("federation frame too large");
		chunks.push(buffer);
	}
	const frame: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
	const receipt = await acceptFederatedMessage(route, frame);
	process.stdout.write(`${JSON.stringify(receipt)}\n`);
}

main().catch(() => {
	// Never echo paths, frame contents, or remote-supplied input to the peer.
	process.stderr.write("Federation receive failed\n");
	process.exitCode = 1;
});
