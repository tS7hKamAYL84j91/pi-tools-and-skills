/**
 * Unit tests for the pure subagents config/routing helper.
 *
 * No model calls, process spawning, filesystem, or environment reads — the
 * helper operates only on caller-supplied settings/env objects.
 */
import { describe, expect, it } from "vitest";
import {
	DEFAULT_MAX_WORKERS,
	MAX_WORKERS_ENV,
	SUBAGENT_CLASSIFICATIONS,
	resolveSubagentConfig,
	resolveSubagentRoute,
	type ResolvedRoute,
	type SubagentClassification,
	type SubagentConfig,
} from "../../extensions/pi-subagents/spawner/config.js";

const emptyEnv: NodeJS.ProcessEnv = {};

const noRoutes = (): SubagentConfig => resolveSubagentConfig({}, emptyEnv);

describe("resolveSubagentConfig — maxWorkers", () => {
	it("defaults to built-in 3 when no source supplies a value", () => {
		expect(noRoutes().maxWorkers).toBe(DEFAULT_MAX_WORKERS);
		expect(noRoutes().maxWorkers).toBe(3);
	});

	it("uses PI_SUBAGENTS_MAX_WORKERS when no pi setting is present", () => {
		const cfg = resolveSubagentConfig({}, { [MAX_WORKERS_ENV]: "7" });
		expect(cfg.maxWorkers).toBe(7);
	});

	it("prefers the explicit pi setting over the env var", () => {
		const cfg = resolveSubagentConfig(
			{ subagents: { maxWorkers: 9 } },
			{ [MAX_WORKERS_ENV]: "4" },
		);
		expect(cfg.maxWorkers).toBe(9);
	});

	it("prefers the explicit pi setting over the built-in default", () => {
		const cfg = resolveSubagentConfig(
			{ subagents: { maxWorkers: 1 } },
			emptyEnv,
		);
		expect(cfg.maxWorkers).toBe(1);
	});

	it("accepts the upper bound 32", () => {
		expect(resolveSubagentConfig({ subagents: { maxWorkers: 32 } }, emptyEnv).maxWorkers).toBe(32);
	});

	it.each([0, 33, 3.5, -2, "abc", null, true, { n: 2 }])(
		"throws on invalid explicit pi setting %j",
		(value) => {
			expect(() =>
				resolveSubagentConfig({ subagents: { maxWorkers: value } }, emptyEnv),
			).toThrow(/maxWorkers/);
		},
	);

	it("throws on invalid env value instead of silently falling back", () => {
		expect(() =>
			resolveSubagentConfig({}, { [MAX_WORKERS_ENV]: "not-a-number" }),
		).toThrow(/PI_SUBAGENTS_MAX_WORKERS/);
		expect(() =>
			resolveSubagentConfig({}, { [MAX_WORKERS_ENV]: "40" }),
		).toThrow(/PI_SUBAGENTS_MAX_WORKERS/);
	});

	it("treats an empty env value as absent and defaults", () => {
		const cfg = resolveSubagentConfig({}, { [MAX_WORKERS_ENV]: "" });
		expect(cfg.maxWorkers).toBe(DEFAULT_MAX_WORKERS);
	});
});

describe("resolveSubagentConfig — settings.subagents shape", () => {
	it("treats absent settings.subagents as empty", () => {
		expect(noRoutes().maxWorkers).toBe(DEFAULT_MAX_WORKERS);
		expect(resolveSubagentConfig({ other: 1 }, emptyEnv).maxWorkers).toBe(
			DEFAULT_MAX_WORKERS,
		);
	});

	it.each(["oops", ["x"], 5, true, null])(
		"rejects present malformed settings.subagents (%j)",
		(bad) => {
			expect(() =>
				resolveSubagentConfig({ subagents: bad }, emptyEnv),
			).toThrow(/subagents/);
		},
	);
});

describe("resolveSubagentConfig — modelRoutes", () => {
	it("yields empty routes when none are supplied", () => {
		expect(noRoutes().modelRoutes).toEqual({});
	});

	it("parses valid routes keyed by classification", () => {
		const cfg = resolveSubagentConfig(
			{
				subagents: {
					modelRoutes: {
						sequential: { model: "provider/model-a", thinking: "medium" },
						"tool-heavy": { model: "provider/model-b" },
					},
				},
			},
			emptyEnv,
		);
		expect(cfg.modelRoutes.sequential).toEqual({
			model: "provider/model-a",
			thinking: "medium",
		});
		expect(cfg.modelRoutes["tool-heavy"]).toEqual({ model: "provider/model-b" });
	});

	it("allows a colon inside a model id", () => {
		const cfg = resolveSubagentConfig(
			{ subagents: { modelRoutes: { sequential: { model: "provider/model:cloud" } } } },
			emptyEnv,
		);
		expect(cfg.modelRoutes.sequential?.model).toBe("provider/model:cloud");
	});

	it("rejects unknown route classifications", () => {
		expect(() =>
			resolveSubagentConfig(
				{ subagents: { modelRoutes: { bogus: { model: "a/b" } } } },
				emptyEnv,
			),
		).toThrow(/known classification/);
	});

	it("rejects a non-object modelRoutes block", () => {
		expect(() =>
			resolveSubagentConfig({ subagents: { modelRoutes: "nope" } }, emptyEnv),
		).toThrow(/modelRoutes/);
	});

	it.each([
		{ sequential: { thinking: "low" } },
		{ sequential: { model: "" } },
		{ sequential: { model: "no-slash" } },
		{ sequential: { model: "/missing-provider" } },
		{ sequential: { model: "provider/" } },
		{ sequential: { model: "a/b/" } },
		{ sequential: { model: "provider/spaces here" } },
		{ sequential: { model: "provider/*" } },
		{ sequential: { model: "provider/mode?" } },
		{ sequential: { model: "provider/fuzzy~" } },
	])("rejects malformed route %j", (badRoutes) => {
		expect(() =>
			resolveSubagentConfig({ subagents: { modelRoutes: badRoutes } }, emptyEnv),
		).toThrow(/model|provider\/modelId/);
	});

	it("rejects an invalid thinking level in a route", () => {
		expect(() =>
			resolveSubagentConfig(
				{ subagents: { modelRoutes: { sequential: { model: "a/b", thinking: "turbo" } } } },
				emptyEnv,
			),
		).toThrow(/thinking/);
	});

	it("does not echo raw invalid values in errors", () => {
		try {
			resolveSubagentConfig(
				{ subagents: { modelRoutes: { sequential: { model: "sekrit-token-abc123" } } } },
				emptyEnv,
			);
			expect.unreachable("should have thrown");
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			expect(msg).not.toContain("sekrit-token-abc123");
		}
	});

	it("resolves a config that mixes a routing block with defaults", () => {
		const cfg = resolveSubagentConfig(
			{ subagents: { modelRoutes: { parallelisable: { model: "x/y" } } } },
			{ [MAX_WORKERS_ENV]: "5" },
		);
		expect(cfg.maxWorkers).toBe(5);
		expect(cfg.modelRoutes.parallelisable).toEqual({ model: "x/y" });
	});
});

describe("resolveSubagentRoute", () => {
	it("accepts exact namespaced model IDs", () => {
		const config = resolveSubagentConfig({ subagents: { modelRoutes: { sequential: { model: "fixture/family/model:tag" } } } }, {});
		expect(resolveSubagentRoute(config, "sequential").model).toBe("fixture/family/model:tag");
	});
	const cfg: SubagentConfig = {
		maxWorkers: 3,
		modelRoutes: {
			sequential: { model: "provider/route-model", thinking: "medium" },
			parallelisable: { model: "provider/route-parallel" },
		},
	};

	it("returns undefined model/thinking when no classification is supplied", () => {
		expect(resolveSubagentRoute(cfg)).toEqual({ model: undefined, thinking: undefined });
	});

	it("returns the route model and thinking for a routed classification", () => {
		const cls: SubagentClassification = "sequential";
		const resolved: ResolvedRoute = resolveSubagentRoute(cfg, cls);
		expect(resolved).toEqual({
			model: "provider/route-model",
			thinking: "medium",
		});
	});

	it("returns undefined for a known but unrouted classification", () => {
		expect(resolveSubagentRoute(cfg, "high-entropy-search")).toEqual({
			model: undefined,
			thinking: undefined,
		});
	});

	it("throws on an unknown classification", () => {
		expect(() => resolveSubagentRoute(cfg, "bogus")).toThrow(/known classification/);
	});

	it("explicit model overrides the route model without inheriting route thinking", () => {
		expect(resolveSubagentRoute(cfg, "sequential", "provider/explicit-model")).toEqual({
			model: "provider/explicit-model",
			thinking: undefined,
		});
	});

	it("explicit thinking overrides the route thinking", () => {
		expect(resolveSubagentRoute(cfg, "sequential", undefined, "high")).toEqual({
			model: "provider/route-model",
			thinking: "high",
		});
	});

	it("explicit model + explicit thinking override both", () => {
		expect(resolveSubagentRoute(cfg, "sequential", "provider/explicit-model", "low")).toEqual({
			model: "provider/explicit-model",
			thinking: "low",
		});
	});

	it("does NOT inherit route thinking when explicit model overrides without explicit thinking", () => {
		expect(cfg.modelRoutes.sequential?.thinking).toBe("medium");
		expect(resolveSubagentRoute(cfg, "sequential", "provider/explicit-model")).toEqual({
			model: "provider/explicit-model",
			thinking: undefined,
		});
	});

	it("sets model without thinking when explicit model and route has no thinking", () => {
		expect(resolveSubagentRoute(cfg, "parallelisable", "provider/explicit-model")).toEqual({
			model: "provider/explicit-model",
			thinking: undefined,
		});
	});

	it("explicit model with no classification yields only the model", () => {
		expect(resolveSubagentRoute(cfg, undefined, "provider/standalone-model")).toEqual({
			model: "provider/standalone-model",
			thinking: undefined,
		});
	});

	it("accepts a colon inside an explicit override model id", () => {
		expect(resolveSubagentRoute(cfg, "sequential", "provider/model:cloud").model).toBe(
			"provider/model:cloud",
		);
	});

	it.each(["   ", "no-slash", "provider/*", "a/b/", "provider/spaces here", "provider/fuzzy~"])(
		"rejects invalid explicit model (%j)",
		(bad) => {
			expect(() => resolveSubagentRoute(cfg, "sequential", bad)).toThrow(
				/provider\/modelId|explicit model/,
			);
		},
	);

	it("rejects invalid explicit thinking", () => {
		expect(() =>
			resolveSubagentRoute(cfg, "sequential", undefined, "turbo" as never),
		).toThrow(/explicit thinking/);
	});

	it("accepts every known classification as a route key", () => {
		for (const c of SUBAGENT_CLASSIFICATIONS) {
			const cfgFor = resolveSubagentConfig(
				{ subagents: { modelRoutes: { [c]: { model: "always/b" } } } },
				emptyEnv,
			);
			expect(cfgFor.modelRoutes[c]).toEqual({ model: "always/b" });
		}
	});
});
