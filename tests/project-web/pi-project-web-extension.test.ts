import type {
	ExtensionAPI,
	ExtensionToolContext,
} from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import projectWeb from "../../extensions/pi-project-web/index.js";
import { findCurrentAgentIdentity } from "../../lib/agent-identity.js";
import { callNative } from "../../extensions/pi-project-web/native.js";
import { createAttributed } from "../../extensions/pi-project-web/writer.js";

vi.mock("../../lib/agent-identity.js", () => ({
	findCurrentAgentIdentity: vi.fn(),
}));
vi.mock("../../extensions/pi-project-web/native.js", () => ({
	callNative: vi.fn(),
}));
vi.mock("../../extensions/pi-project-web/writer.js", () => ({
	createAttributed: vi.fn(),
}));
function register() {
	const registerTool =
		vi.fn<
			(tool: {
				execute: (
					id: string,
					input: { request: Record<string, unknown> },
					signal: undefined,
					update: undefined,
					context: ExtensionToolContext,
				) => Promise<unknown>;
			}) => void
		>();
	projectWeb({ registerTool } as unknown as ExtensionAPI);
	return registerTool;
}
const ctx = {
	sessionManager: { getSessionFile: () => "/fixture/session" },
} as ExtensionToolContext;
beforeEach(() => {
	vi.stubEnv("PI_PANOPTICON_PARENT_ID", undefined);
	vi.stubEnv("PI_PANOPTICON_SPAWN_NAME", undefined);
});
afterEach(() => {
	vi.unstubAllEnvs();
	vi.resetAllMocks();
});
it("does not register a tool without rollout opt-in", () => {
	vi.stubEnv("PROJECT_WEB_ENABLED", "");
	expect(register()).not.toHaveBeenCalled();
});
it.each([
	"PI_PANOPTICON_PARENT_ID",
	"PI_PANOPTICON_SPAWN_NAME",
])("does not register in an opted-in lead’s RPC child (%s)", (marker) => {
	vi.stubEnv("PROJECT_WEB_ENABLED", "1");
	vi.stubEnv(marker, "fixture");
	expect(register()).not.toHaveBeenCalled();
});
it("binds each write to the current registered name and fails closed without it", async () => {
	vi.stubEnv("PROJECT_WEB_ENABLED", "1");
	const tool = register().mock.calls[0]?.[0];
	if (!tool) throw Error("Project Web tool not registered");
	vi.mocked(findCurrentAgentIdentity)
		.mockReturnValueOnce({ id: "1", name: "Q" })
		.mockReturnValueOnce({ id: "2", name: "Worker", namespace: "parent" })
		.mockReturnValueOnce(null);
	vi.mocked(createAttributed).mockResolvedValue({ work_id: 1 });
	const call = () =>
		tool.execute(
			"1",
			{ request: { action: "create", text: "finding" } },
			undefined,
			undefined,
			ctx,
		);
	await call();
	await call();
	await expect(call()).rejects.toThrow(/session-matched/);
	expect(findCurrentAgentIdentity).toHaveBeenCalledWith("/fixture/session");
	expect(vi.mocked(createAttributed).mock.calls.map((c) => c[0])).toEqual([
		"Q",
		"parent/Worker",
	]);
	expect(callNative).not.toHaveBeenCalled();
});
it("quotes only into a newly attributed work and identifies partial writes", async () => {
	vi.stubEnv("PROJECT_WEB_ENABLED", "1");
	const tool = register().mock.calls[0]?.[0];
	if (!tool) throw Error("tool missing");
	vi.mocked(findCurrentAgentIdentity).mockReturnValue({ id: "1", name: "Q" });
	vi.mocked(createAttributed).mockResolvedValue({ work_id: 27 });
	const execute = (end: number) =>
		tool.execute(
			"1",
			{ request: { action: "quote", source_work: 4, start: 0, end } },
			undefined,
			undefined,
			ctx,
		);
	await expect(execute(0)).rejects.toThrow(/nonempty/);
	expect(createAttributed).not.toHaveBeenCalled();
	vi.mocked(callNative)
		.mockResolvedValueOnce({ text: "ab" })
		.mockRejectedValueOnce(Error("unavailable"));
	await expect(execute(2)).rejects.toThrow("xudanu://work/27");
	expect(callNative).toHaveBeenLastCalledWith(
		"Q",
		"transclude",
		{ source_work: 4, start: 0, end: 2, into_work: 27, at: 0 },
		undefined,
	);
});
