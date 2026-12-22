/**
 * Extension activation smoke tests.
 *
 * Verifies each extension registers its public tools and slash commands when
 * loaded against a fake ExtensionAPI. This catches refactors that accidentally
 * drop registration calls while still leaving isolated unit tests green.
 */

import { createEventBus, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import automationsExtension from "../../extensions/pi-automations/index.js";
import fileWatchExtension from "../../extensions/pi-file-watch/index.js";
import goalExtension from "../../extensions/pi-goal/index.js";
import kanbanExtension from "../../extensions/pi-kanban/index.js";
import matrixExtension from "../../extensions/pi-matrix/index.js";
import ollamaModelsExtension from "../../extensions/pi-ollama-models/index.js";
import panopticonExtension from "../../extensions/pi-agent-hub/index.js";
import boostExtension from "../../extensions/pi-boost/index.js";
import subagentsExtension from "../../extensions/pi-subagents/index.js";
import voiceExtension from "../../extensions/pi-voice/index.js";

interface ToolParameters {
	properties?: Record<string, unknown>;
}

interface NamedRegistration {
	name: string;
	parameters?: ToolParameters;
}

interface CapturedRegistrations {
	providers: Set<string>;
	tools: Set<string>;
	toolParameters: Map<string, ToolParameters>;
	commands: Set<string>;
	shortcuts: Set<string>;
	flags: Set<string>;
	events: Set<string>;
}

interface FakeExtensionApi {
	registerProvider: (provider: string | { id: string }) => void;
	events: ExtensionAPI["events"];
	registerTool: (definition: NamedRegistration) => void;
	registerCommand: (name: string, definition: unknown) => void;
	registerShortcut: (key: string, definition: unknown) => void;
	registerFlag: (name: string, definition: unknown) => void;
	on: (event: string, handler: unknown) => void;
	getFlag: (name: string) => unknown;
	sendMessage: (message: unknown, options?: unknown) => void;
	sendUserMessage: (message: string, options?: unknown) => void;
}

function createFakeApi(): {
	api: ExtensionAPI;
	registrations: CapturedRegistrations;
} {
	const registrations: CapturedRegistrations = {
		providers: new Set<string>(),
		tools: new Set<string>(),
		toolParameters: new Map<string, ToolParameters>(),
		commands: new Set<string>(),
		shortcuts: new Set<string>(),
		flags: new Set<string>(),
		events: new Set<string>(),
	};
	const api: FakeExtensionApi = {
		registerProvider(provider) {
			registrations.providers.add(typeof provider === "string" ? provider : provider.id);
		},
		events: createEventBus(),
		registerTool(definition) {
			registrations.tools.add(definition.name);
			if (definition.parameters) {
				registrations.toolParameters.set(
					definition.name,
					definition.parameters,
				);
			}
		},
		registerCommand(name) {
			registrations.commands.add(name);
		},
		registerShortcut(key) {
			registrations.shortcuts.add(key);
		},
		registerFlag(name) {
			registrations.flags.add(name);
		},
		on(event) {
			registrations.events.add(event);
		},
		getFlag() {
			return undefined;
		},
		sendMessage() {
			// Registration tests do not execute handlers.
		},
		sendUserMessage() {
			// Registration tests do not execute handlers.
		},
	};

	// The fake implements the ExtensionAPI surface used during registration.
	return { api: api as unknown as ExtensionAPI, registrations };
}

function expectRegistered(actual: Set<string>, expected: string[]): void {
	expect([...actual].sort()).toEqual([...expected].sort());
}

function expectDeprecatedGateParameter(
	registrations: CapturedRegistrations,
	toolName: string,
	parameterName: "gateCommand" | "gate_command",
): void {
	const parameters = registrations.toolParameters.get(toolName);
	expect(parameters, `${toolName} parameters`).toBeDefined();
	const property = parameters?.properties?.[parameterName];
	expect(property, `${toolName}.${parameterName}`).toMatchObject({
		deprecated: true,
		description: expect.stringMatching(/ignored.*never executed/i),
	});
}

describe("extension registration smoke tests", () => {
	it("pi-boost registers /boost with KISS single-model surface", () => {
		const { api, registrations } = createFakeApi();
		boostExtension(api);
		expectRegistered(registrations.commands, ["boost"]);
		expectRegistered(registrations.tools, []);
		expectRegistered(registrations.events, ["agent_settled", "session_shutdown"]);
	});
	it("retains deprecated, ignored gate inputs in Goal and Kanban public schemas", () => {
		const goal = createFakeApi();
		goalExtension(goal.api);
		expectDeprecatedGateParameter(
			goal.registrations,
			"goal_complete",
			"gate_command",
		);

		const kanban = createFakeApi();
		kanbanExtension(kanban.api);
		expectDeprecatedGateParameter(
			kanban.registrations,
			"kanban_complete",
			"gate_command",
		);
	});
	it("kanban registers its tools, commands, flags, shortcuts, and lifecycle hooks", () => {
		const { api, registrations } = createFakeApi();

		kanbanExtension(api);

		expectRegistered(registrations.tools, [
			"kanban_block",
			"kanban_claim",
			"kanban_compact",
			"kanban_complete",
			"kanban_create",
			"kanban_delete",
			"kanban_edit",
			"kanban_export_json",
			"kanban_move",
			"kanban_unblock",
			"kanban_watch",
		]);
		expectRegistered(registrations.commands, ["kanban", "kanban-watch"]);
		expectRegistered(registrations.flags, []);
		expectRegistered(registrations.shortcuts, ["ctrl+shift+k"]);
		expectRegistered(registrations.events, [
			"agent_end",
			"session_shutdown",
			"session_start",
		]);
	});

	it("pi-file-watch registers its tools, command, and lifecycle hooks", () => {
		const { api, registrations } = createFakeApi();

		fileWatchExtension(api);

		expectRegistered(registrations.tools, [
			"file_watch_list",
			"file_watch_reload",
		]);
		expectRegistered(registrations.commands, ["file-watch"]);
		expectRegistered(registrations.events, [
			"session_shutdown",
			"session_start",
		]);
	});

	it("matrix registers its command and lifecycle hooks", () => {
		const { api, registrations } = createFakeApi();

		matrixExtension(api);

		expectRegistered(registrations.tools, []);
		expectRegistered(registrations.commands, ["matrix"]);
		expectRegistered(registrations.events, [
			"before_agent_start",
			"session_shutdown",
			"session_start",
		]);
	});

	it("pi-automations registers its always-direct tools, commands, and lifecycle hooks", () => {
		const { api, registrations } = createFakeApi();

		automationsExtension(api);

		expectRegistered(registrations.tools, [
			"automations_approval_approve",
			"automations_approval_defer",
			"automations_approval_inbox_list",
			"automations_approval_reject",
			"automations_governance_resolve",
			"automations_schedule_add",
			"automations_schedule_remove",
			"automations_schedule_run",
			"automations_workspace_create",
			"automations_workspace_read",
			"automations_workspace_update",
		]);
		expectRegistered(registrations.commands, [
			"automations",
			"automations-doctor",
			"pi-scheduler",
			"automations-schedules",
			"automations-status",
			"automations-workspaces",
		]);
		expectRegistered(registrations.events, [
			"agent_end",
			"agent_settled",
			"before_agent_start",
			"session_shutdown",
			"session_start",
		]);
	});

	it("pi-goal registers its command, tools, and lifecycle hooks", () => {
		const { api, registrations } = createFakeApi();

		goalExtension(api);

		expectRegistered(registrations.tools, [
			"goal_complete",
			"goal_get",
			"goal_hook",
			"goal_block",
		]);
		expectRegistered(registrations.commands, ["goal", "goal-clear"]);
		expectRegistered(registrations.events, [
			"agent_end",
			"agent_settled",
			"before_agent_start",
			"input",
			"session_start",
			"session_shutdown",
		]);
	});

	it("pi-agent-hub registers its tools, commands, shortcuts, and lifecycle hooks", () => {
		const { api, registrations } = createFakeApi();

		panopticonExtension(api);

		expectRegistered(registrations.tools, [
			"agent_broadcast",
			"agent_peek",
			"agent_send",
			"agent_status",
			"get_name",
			"message_read",
			"message_send",
			"set_name",
		]);
		expectRegistered(registrations.commands, [
			"agent-external-list",
			"agent-external-register",
			"agent-external-remove",
			"agent-list-mode",
			"agents",
			"agents-mode",
			"panopticon-reconcile",
			"send",
		]);
		expectRegistered(registrations.shortcuts, ["ctrl+shift+o"]);
		expectRegistered(registrations.events, [
			"agent_end",
			"agent_start",
			"input",
			"model_select",
			"session_compact",
			"session_shutdown",
			"session_start",
			"session_tree",
			"tool_call",
			// Turn boundary used to avoid re-queuing an unconsumed message reminder.
			"turn_end",
		]);
	});

	it("pi-subagents registers worker tools separately from Agent Hub", () => {
		const { api, registrations } = createFakeApi();
		subagentsExtension(api);
		expectRegistered(registrations.tools, ["spawn_agent", "rpc_send", "list_spawned", "kill_agent"]);
		expectRegistered(registrations.commands, []);
		expectRegistered(registrations.events, ["session_start", "session_shutdown"]);
	});

	it.each([true, false])("combined Hub/Subagents preserves the former tool set (Hub first: %s)", (hubFirst) => {
		const { api, registrations } = createFakeApi();
		const extensions = hubFirst ? [panopticonExtension, subagentsExtension] : [subagentsExtension, panopticonExtension];
		for (const extension of extensions) extension(api);
		expectRegistered(registrations.tools, [
			"agent_broadcast", "agent_peek", "agent_send", "agent_status", "get_name", "set_name",
			"message_read", "message_send", "spawn_agent", "rpc_send", "list_spawned", "kill_agent",
		]);
	});

	it("pi-voice registers its command, flags, and lifecycle hooks", () => {
		const { api, registrations } = createFakeApi();

		voiceExtension(api);

		expectRegistered(registrations.commands, ["voice"]);
		expectRegistered(registrations.tools, []);
		expectRegistered(registrations.flags, ["voice-dir", "voice-talk-lab"]);
		expectRegistered(registrations.events, [
			"agent_settled",
			"model_select",
			"session_shutdown",
			"session_start",
			"session_tree",
			"tool_call",
		]);
	});

	it("pi-ollama-models registers its native provider and explicit sync tool", () => {
		const { api, registrations } = createFakeApi();

		ollamaModelsExtension(api);

		expectRegistered(registrations.providers, ["ollama"]);
		expectRegistered(registrations.tools, ["pi_ollama_sync_models"]);
		expectRegistered(registrations.commands, []);
		expectRegistered(registrations.events, []);
	});
});
