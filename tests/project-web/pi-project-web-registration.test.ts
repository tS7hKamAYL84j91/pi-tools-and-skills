import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import projectWeb from "../../extensions/pi-project-web/index.js";
import * as settings from "../../lib/pi-settings.js";
import {
	PANOPTICON_PARENT_ID_ENV,
	PANOPTICON_SPAWN_NAME_ENV,
} from "../../lib/agent-registry.js";

function register() {
	const registerTool = vi.fn();
	projectWeb({ registerTool, on: vi.fn() } as unknown as ExtensionAPI);
	return registerTool;
}

beforeEach(() => {
	vi.stubEnv("PROJECT_WEB_ENABLED", "1");
	vi.stubEnv("PROJECT_WEB_FOAM_BIN", "/fixture/foam");
	vi.stubEnv("PROJECT_WEB_FOAM_WRITE", undefined);
	vi.stubEnv(PANOPTICON_PARENT_ID_ENV, undefined);
	vi.stubEnv(PANOPTICON_SPAWN_NAME_ENV, undefined);
});
afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
});

it.each([
	"PROJECT_WEB_ENABLED",
	"PROJECT_WEB_FOAM_BIN",
])("does not expose a tool without %s", (key) => {
	vi.stubEnv(key, undefined);
	expect(register()).not.toHaveBeenCalled();
});
it.each([
	PANOPTICON_PARENT_ID_ENV,
	PANOPTICON_SPAWN_NAME_ENV,
])("excludes managed descendants marked by %s", (key) => {
	vi.stubEnv(key, "fixture");
	expect(register()).not.toHaveBeenCalled();
});
it("limits worker registration to an opted-in session, with no capture, recall or management", async () => {
	vi.stubEnv(PANOPTICON_SPAWN_NAME_ENV, "editor");
	for (const key of ["WRITE", "MANAGE", "CAPTURE", "RECALL"])
		vi.stubEnv(`PROJECT_WEB_FOAM_${key}`, "1");
	const on = vi.fn(),
		registerTool = vi.fn();
	const read = vi
		.spyOn(settings, "readPiSettingsBlock")
		.mockResolvedValue({ workerSessions: ["allowed"] });
	projectWeb({ on, registerTool } as unknown as ExtensionAPI);
	const start = on.mock.calls[0]?.[1];
	const ctx = (id: string) => ({ sessionManager: { getSessionId: () => id } });
	await start({}, ctx("other"));
	expect(registerTool).not.toHaveBeenCalled();
	await start({}, ctx("allowed"));
	expect(read).toHaveBeenCalledWith(
		"projectWeb",
		expect.stringMatching(/settings\.json$/),
	);
	expect(registerTool).toHaveBeenCalledOnce();
	const tool = registerTool.mock.calls[0]?.[0];
	expect(JSON.stringify(tool.parameters)).toContain('"sources"');
	expect(JSON.stringify(tool.parameters)).toContain('"locate"');
	expect(JSON.stringify(tool.parameters)).not.toContain('"delete"');
	expect(on.mock.calls.map(([key]) => key)).toEqual([
		"session_start",
		"session_tree",
		"context",
	]);
	await expect(
		tool.execute(
			"id",
			{ request: { action: "locate" } },
			undefined,
			undefined,
			ctx("other"),
		),
	).rejects.toThrow("session changed");
});
it("is read-only unless creation is explicitly enabled", () => {
	const readOnly = register();
	expect(readOnly).toHaveBeenCalledOnce();
	expect(readOnly.mock.calls[0]?.[0]).toMatchObject({ name: "project_web" });
	expect(JSON.stringify(readOnly.mock.calls[0]?.[0].parameters)).not.toContain(
		'"const":"create"',
	);
	vi.stubEnv("PROJECT_WEB_FOAM_WRITE", "1");
	const writable = register();
	expect(writable).toHaveBeenCalledOnce();
	expect(JSON.stringify(writable.mock.calls[0]?.[0].parameters)).toContain(
		'"const":"create"',
	);
});
