import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import projectWeb from "../../extensions/pi-project-web/index.js";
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
afterEach(() => vi.unstubAllEnvs());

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
