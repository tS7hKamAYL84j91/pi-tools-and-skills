import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	createAgentSession, createToolSearchExtension, DefaultResourceLoader,
	ModelRuntime, SessionManager, SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { expect, it } from "vitest";
import type { PiScheduler } from "../../extensions/pi-automations/pi-scheduler.js";
import { registerAutomationsTools } from "../../extensions/pi-automations/tools.js";

const diagnostics = [
	"automations_status", "automations_doctor", "automations_workspace_list",
	"automations_schedule_list", "automations_schedule_preview",
];

it.each([
	{ profile: "missing search", withSearch: false, enableSearch: true, deferred: false },
	{ profile: "inactive search", withSearch: true, enableSearch: false, deferred: false },
	{ profile: "active search", withSearch: true, enableSearch: true, deferred: true },
	{ profile: "excluded search", withSearch: true, enableSearch: true, deferred: false, excludeTools: ["tool_search"] },
	{ profile: "restricted without search", withSearch: true, enableSearch: true, deferred: false, tools: ["read", "automations_status"] },
	{ profile: "restricted with search", withSearch: true, enableSearch: true, deferred: true, tools: ["read", "tool_search", "automations_status"] },
	{ profile: "read-only allowlist", withSearch: true, enableSearch: true, deferred: false, tools: ["read"] },
	{ profile: "no tools", withSearch: true, enableSearch: true, deferred: false, tools: [] },
])("preserves the $profile tool profile", async ({ withSearch, enableSearch, deferred, tools, excludeTools }) => {
	const cwd = await mkdtemp(join(tmpdir(), "pi-automations-profile-"));
	try {
		const settingsManager = SettingsManager.inMemory(enableSearch ? { defaultTools: ["read", "tool_search"] } : {});
		const resourceLoader = new DefaultResourceLoader({
			cwd, agentDir: cwd, settingsManager, noExtensions: true,
			extensionFactories: [
				...(withSearch ? [createToolSearchExtension()] : []),
				pi => registerAutomationsTools(pi, {} as PiScheduler),
			],
		});
		await resourceLoader.reload();
		const modelRuntime = await ModelRuntime.create({ authPath: join(cwd, "auth.json"), modelsPath: null, refreshOnCreate: false });
		const { session } = await createAgentSession({
			cwd, resourceLoader, modelRuntime, settingsManager, sessionManager: SessionManager.inMemory(cwd), tools, excludeTools,
		});
		try {
			await session.bindExtensions({});
			const active = session.getActiveToolNames();
			const registry = session.getAllTools();
			const allowedDiagnostics = diagnostics.filter(name => !tools || tools.includes(name));
			for (const name of diagnostics) {
				const allowed = allowedDiagnostics.includes(name);
				expect(registry.find(tool => tool.name === name)?.exposure).toBe(allowed ? (deferred ? "deferred" : "direct") : undefined);
				expect(active.includes(name)).toBe(allowed && !deferred);
			}
			for (const name of ["automations_schedule_remove", "automations_approval_approve",
				"automations_approval_reject", "automations_approval_defer", "automations_workspace_read"]) {
				expect(registry.find(tool => tool.name === name)?.exposure).toBe(tools ? undefined : "direct");
				expect(active.includes(name)).toBe(!tools);
			}
			if (deferred) {
				const result = await session.getToolDefinition("tool_search")?.execute("search", { query: "automations_status", limit: 1 }, undefined, undefined, undefined as never);
				expect(result?.details).toEqual({ loaded: ["automations_status"] });
				expect(session.getActiveToolNames()).toContain("automations_status");
			}
		} finally {
			session.dispose();
		}
	} finally {
		await rm(cwd, { recursive: true, force: true });
	}
});
