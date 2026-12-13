import { spawnRuntimeChildProcess } from "../../lib/runtime-child-process.js";

/** v1.23.5's newline-delimited stdio bridge accepts one tools/call and EOF. No shell, host listener or automatic retry. */
export async function callNative(
	agent: string,
	tool: string,
	args: Record<string, unknown>,
	signal?: AbortSignal,
): Promise<unknown> {
	const timeout = AbortSignal.timeout(30_000);
	const child = await spawnRuntimeChildProcess({
		label: "Project Web bridge",
		command: "/usr/bin/podman",
		cwd: "/",
		args: [
			"--remote=false",
			"exec",
			"-i",
			"coas-project-web",
			"/app/xudanu-mcp",
			"--server",
			"ws://127.0.0.1:28474",
			"--enable-agent-writes",
			"--llm-model",
			agent,
		],
		stdin:
			JSON.stringify({
				jsonrpc: "2.0",
				id: 1,
				method: "tools/call",
				params: { name: tool, arguments: args },
			}) + "\n",
		signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
	});
	if (!child.ok)
		throw Error(
			`${child.error ?? "Xudanu bridge failed"}; check the user service. Inspect before retrying a write.`,
		);
	const reply = JSON.parse(child.stdout) as {
		id?: number;
		error?: { message?: string };
		result?: {
			isError?: boolean;
			content?: { type?: string; text?: string }[];
		};
	};
	const block = reply.result?.content?.[0];
	if (
		reply.id !== 1 ||
		reply.error ||
		reply.result?.isError ||
		block?.type !== "text" ||
		!block.text
	) {
		throw Error(
			reply.error?.message ?? block?.text ?? "Invalid Xudanu bridge response",
		);
	}
	return JSON.parse(block.text) as unknown;
}
