import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Provider } from "@earendil-works/pi-ai";
import { type ExtensionAPI, ModelRuntime } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import ollamaModelsExtension from "../extensions/pi-ollama-models/index.js";

let root: string;
let modelsPath: string;

beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), "pi-ollama-refresh-"));
	modelsPath = join(root, "models.json");
	vi.stubEnv("PI_CODING_AGENT_DIR", root);
	vi.stubEnv("PI_OLLAMA_MODELS_PATH", undefined);
	vi.stubEnv("PI_OLLAMA_COMMAND", join(root, "ollama"));
});

afterEach(async () => {
	vi.unstubAllEnvs();
	await rm(root, { recursive: true, force: true });
});

async function createRuntime() {
	const runtime = await ModelRuntime.create({ modelsPath, authPath: join(root, "auth.json"), modelsStorePath: join(root, "models-store.json") });
	const registerTool = vi.fn<(tool: { execute(id: string, params: { dryRun?: boolean }): Promise<{ details: Record<string, unknown> }> }) => void>();
	const on = vi.fn();
	ollamaModelsExtension({
		on,
		registerProvider: (provider: Provider) => runtime.registerNativeProvider(provider),
		registerTool,
	} as unknown as ExtensionAPI);
	expect(on).not.toHaveBeenCalled();
	const tool = registerTool.mock.calls[0]?.[0];
	if (!tool) throw new Error("sync tool was not registered");
	return { runtime, tool };
}

async function fixture(script: string) {
	await writeFile(join(root, "ollama"), `#!/bin/sh
${script}
`, { mode: 0o700 });
}

const probe = `if [ "$1" = list ]; then
  printf 'NAME ID SIZE MODIFIED\nfixture:latest abc 1 GB now\n'
else
  printf 'architecture qwen3\ncontext length 20480\n'
fi`;

function refresh(runtime: ModelRuntime, allowNetwork = true) {
	return runtime.refresh({ providers: ["ollama"], allowNetwork });
}

describe("Ollama native catalog in pinned Pi", () => {
	it("refreshes metadata without touching models.json and lets Pi apply explicit overrides", async () => {
		const config = JSON.stringify({ providers: {
			ollama: {
				baseUrl: "http://127.0.0.1:11435/v1",
				apiKey: "fixture-key",
				compat: { supportsDeveloperRole: true },
				modelOverrides: { "fixture:latest": { name: "My Ollama", maxTokens: 1024 } },
			},
		} });
		await writeFile(modelsPath, config);
		await fixture(probe.replace("else", "else\n  exit 1"));
		const { runtime } = await createRuntime();
		await refresh(runtime, false);
		expect(runtime.getModel("ollama", "fixture:latest")).toBeUndefined();
		expect((await refresh(runtime)).errors.size).toBe(0);
		expect(runtime.getModel("ollama", "fixture:latest")?.contextWindow).toBe(8192);
		await fixture(probe);
		expect((await refresh(runtime)).errors.size).toBe(0);
		expect(runtime.getAvailableSnapshot()).toEqual(expect.arrayContaining([expect.objectContaining({
			id: "fixture:latest", name: "My Ollama", contextWindow: 20480, maxTokens: 1024,
			baseUrl: "http://127.0.0.1:11435/v1",
			compat: { supportsDeveloperRole: true, supportsReasoningEffort: false, thinkingFormat: "qwen-chat-template" },
		})]));
		expect((await runtime.getAuth("ollama"))?.auth.apiKey).toBe("fixture-key");
		expect(await readFile(modelsPath, "utf8")).toBe(config);
	});

	it("retains the catalog when the service stops but removes models on a successful empty list", async () => {
		await fixture(probe);
		const { runtime } = await createRuntime();
		await refresh(runtime);
		await fixture("exit 1");
		expect((await refresh(runtime)).errors.size).toBe(0);
		expect(runtime.getModel("ollama", "fixture:latest")).toBeDefined();
		await fixture("echo 'NAME ID SIZE MODIFIED'");
		await refresh(runtime);
		expect(runtime.getModel("ollama", "fixture:latest")).toBeUndefined();
		await expect(readFile(modelsPath, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
	});

	it("writes only on explicit sync to the current agent directory", async () => {
		await fixture(probe);
		const { tool } = await createRuntime();
		expect((await tool.execute("preview", { dryRun: true })).details).toMatchObject({ modelsPath, modelCount: 1 });
		await expect(readFile(modelsPath, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
		await tool.execute("sync", {});
		expect(JSON.parse(await readFile(modelsPath, "utf8"))).toMatchObject({
			providers: { ollama: { models: [{ id: "fixture:latest", contextWindow: 20480 }] } },
		});
	});

	it("reports an invalid operator command through Pi's refresh errors", async () => {
		vi.stubEnv("PI_OLLAMA_COMMAND", "ollama");
		const { runtime } = await createRuntime();
		expect((await refresh(runtime)).errors.get("ollama")?.message).toContain("absolute path");
	});

	it("bounds concurrent ollama show probes while preserving model order", async () => {
		const ids = Array.from({ length: 6 }, (_, i) => `m${i}:latest`);
		await fixture(`if [ "$1" = list ]; then
  printf 'NAME ID SIZE MODIFIED\n${ids.map((id) => `${id} abc 1 GB now`).join("\\n")}\n'
else
  printf 'architecture llama\ncontext length 4096\n'
fi`);
		const { runtime } = await createRuntime();
		expect((await refresh(runtime)).errors.size).toBe(0);
		expect(runtime.getAvailableSnapshot().filter((m) => m.provider === "ollama").map((m) => m.id)).toEqual(ids);
	});
});
