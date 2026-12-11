import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { getKeybindings } from "@earendil-works/pi-tui";
import { afterEach, describe, expect, it, vi } from "vitest";
import { registerAutomationsCommands } from "../../extensions/pi-automations/commands.js";
import { addSchedule, listSchedules } from "../../extensions/pi-automations/schedules.js";
import type { PiScheduler } from "../../extensions/pi-automations/pi-scheduler.js";

interface CommandDefinition {
	handler: (args: string, ctx: ExtensionCommandContext) => Promise<void>;
}

function makeCommandFixture(cwd: string) {
	const commands = new Map<string, CommandDefinition>();
	const notify = vi.fn();
	const custom = vi.fn(async (_factory: Parameters<ExtensionCommandContext["ui"]["custom"]>[0]): Promise<unknown> => undefined);
	const api = {
		registerCommand(name: string, definition: CommandDefinition) {
			commands.set(name, definition);
		},
	} as unknown as ExtensionAPI;
	const scheduler = {
		snapshot: vi.fn(() => ({ running: false, enabledSchedules: 0, activeRuns: 0, spawnedRuns: 0 })),
		reconcile: vi.fn(async () => undefined),
	} as unknown as PiScheduler;
	registerAutomationsCommands(api, scheduler);
	const ctx = { cwd, ui: { notify, custom } } as unknown as ExtensionCommandContext;
	return { commands, notify, custom, ctx, scheduler };
}

async function makeAutomationsHome(): Promise<string> {
	const home = await mkdtemp(join(tmpdir(), "pi-automations-command-"));
	await mkdir(join(home, "workspace", "briefing", ".pi", "automations"), { recursive: true });
	await writeFile(join(home, "workspace", "briefing", ".pi", "automations", "workspace.env"), "WORKSPACE_ID=briefing\nPURPOSE=Daily briefing\n");
	await writeFile(join(home, "workspace", "briefing", "CONTEXT.md"), "# Briefing\n");
	return home;
}

describe("Automations slash commands", () => {
	let home: string | undefined;

	afterEach(async () => {
		if (home) await rm(home, { recursive: true, force: true });
		home = undefined;
		vi.unstubAllEnvs();
	});

	it("registers the complete command surface", async () => {
		home = await makeAutomationsHome();
		const fixture = makeCommandFixture(home);
		expect([...fixture.commands.keys()]).toEqual([
			"automations", "automations-status", "automations-doctor", "automations-workspaces", "automations-schedules", "pi-scheduler",
		]);
	});

	it("dispatches subcommands via /automations", async () => {
		home = await makeAutomationsHome();
		vi.stubEnv("AUTOMATIONS_HOME", home);
		const fixture = makeCommandFixture(home);
		await fixture.commands.get("automations")?.handler("workspaces --text", fixture.ctx);
		expect(fixture.notify).toHaveBeenCalledWith("Automations workspaces", "info");
		expect(fixture.custom).toHaveBeenCalled();
	});

	it("parses --text for workspaces and renders the result headlessly", async () => {
		home = await makeAutomationsHome();
		vi.stubEnv("AUTOMATIONS_HOME", home);
		const fixture = makeCommandFixture(home);
		await fixture.commands.get("automations-workspaces")?.handler("  --text  ", fixture.ctx);
		expect(fixture.notify).toHaveBeenCalledWith("Automations workspaces", "info");
		expect(fixture.custom).toHaveBeenCalled();
	});

	it("treats unknown workspace arguments as interactive mode rather than text mode", async () => {
		home = await makeAutomationsHome();
		vi.stubEnv("AUTOMATIONS_HOME", home);
		const fixture = makeCommandFixture(home);
		await fixture.commands.get("automations-workspaces")?.handler("--json", fixture.ctx);
		expect(fixture.custom).toHaveBeenCalled();
		expect(fixture.notify).not.toHaveBeenCalled();
	});

	it.each(["\r", "\x1b"])("keeps the schedule browser read-only (%j)", async (exitKey) => {
		home = await makeAutomationsHome();
		vi.stubEnv("AUTOMATIONS_HOME", home);
		const config = { automationsHome: home };
		await addSchedule(config, { name: "draft", room: "briefing", cron: "0 9 * * *", prompt: "Fixture" });
		const fixture = makeCommandFixture(home);
		fixture.custom.mockImplementationOnce(async factory => {
			let selection: unknown;
			const done = vi.fn((value: unknown) => { selection = value; });
			const theme = { fg: (_color: string, text: string) => text, bold: (text: string) => text };
			const component = await factory({ requestRender() {} } as never, theme as never, getKeybindings() as never, done);
			expect(component.render(100).join("\n")).not.toMatch(/filter|remove/i);
			for (const key of ["d", "r"]) component.handleInput?.(key);
			expect(done).not.toHaveBeenCalled();
			component.handleInput?.(exitKey);
			return selection;
		});
		await fixture.commands.get("automations-schedules")?.handler("", fixture.ctx);
		if (exitKey === "\r") expect(fixture.notify).toHaveBeenCalledWith("Automations schedule dry-run: draft", "info");
		else expect(fixture.notify).not.toHaveBeenCalled();
		expect((await listSchedules(config)).map(({ taskId }) => taskId)).toEqual(["draft"]);
		expect(fixture.scheduler.reconcile).not.toHaveBeenCalled();
	});

	it("renders status, doctor, and scheduler responses", async () => {
		home = await makeAutomationsHome();
		vi.stubEnv("AUTOMATIONS_HOME", home);
		const fixture = makeCommandFixture(home);
		await fixture.commands.get("automations-status")?.handler("", fixture.ctx);
		await fixture.commands.get("automations-doctor")?.handler("", fixture.ctx);
		await fixture.commands.get("pi-scheduler")?.handler("", fixture.ctx);
		expect(fixture.notify).toHaveBeenCalledWith("Automations status", "info");
		expect(fixture.notify).toHaveBeenCalledWith(expect.stringContaining("Automations doctor exit="), expect.any(String));
		expect(fixture.notify).toHaveBeenCalledWith("Pi scheduler", "info");
		expect(fixture.scheduler.reconcile).toHaveBeenCalled();
	});
});
