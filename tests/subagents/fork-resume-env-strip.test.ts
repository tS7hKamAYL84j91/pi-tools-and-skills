/**
 * Fork/resume env strip (OS-spawn level): composes the exact env the
 * fork/resume paths build — buildSpawnEnv(parent.id, spawnName, scope,
 * parentNamespaceAnchor(parent)) — through the REAL spawnChild and its
 * childEnv credential strip, against a mocked node:child_process (the harness
 * mirrors spawn-secret-boundary.test.ts; no SessionManager or extension
 * imports here). Together with fork-resume-env-boundary.test.ts (which pins
 * that the fork/resume paths hand exactly this env to spawnChild) this closes
 * the chain: the highest-entitlement child shapes inherit the namespace
 * identity and keep it through the strip, while every Matrix credential key
 * is withheld. Dummy fixtures only — never real credential material.
 */

import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { spawnChild } from "../../extensions/pi-subagents/spawner/spawn-service.js";
import { buildSpawnEnv } from "../../extensions/pi-subagents/spawner/spawner-launch.js";
import { isMatrixSuppressed } from "../../extensions/pi-matrix/config.js";
import { CHILD_CREDENTIAL_ENV_KEYS } from "../../lib/child-env.js";

const mock = vi.hoisted(() => ({ spawn: vi.fn() }));
vi.mock("node:child_process", () => ({ spawn: mock.spawn }));

function fakeChild() {
	return Object.assign(new EventEmitter(), {
		pid: 23456,
		stdout: new PassThrough(),
		stderr: new PassThrough(),
		stdin: new PassThrough(),
		unref: vi.fn(),
		kill: vi.fn(() => true),
	});
}

function spawnOptionsOf(index = 0): { env: NodeJS.ProcessEnv } {
	const call = mock.spawn.mock.calls[index];
	if (!call) throw new Error("spawn was not called");
	return call[2] as { env: NodeJS.ProcessEnv };
}

/** Plant dummy credential-shaped values in process.env and normalise the
 * suppression state, restoring after. PI_MATRIX_DISABLED is deleted so the
 * pin measures the PARENT_ID branch of isMatrixSuppressed on any host (a
 * Matrix-suppressed shell like this sidekick's would otherwise satisfy the
 * assertion through the host's own flag — the same host-dependence the
 * pane-child-env pin documents). */
function withControlledEnv(run: () => void): void {
	const saved = new Map<string, string | undefined>();
	for (const key of CHILD_CREDENTIAL_ENV_KEYS) {
		saved.set(key, process.env[key]);
		process.env[key] = `fixture-dummy-${key.toLowerCase()}-value`;
	}
	saved.set("PI_MATRIX_DISABLED", process.env.PI_MATRIX_DISABLED);
	delete process.env.PI_MATRIX_DISABLED;
	try {
		run();
	} finally {
		for (const key of CHILD_CREDENTIAL_ENV_KEYS) {
			const original = saved.get(key);
			if (original === undefined) delete process.env[key];
			else process.env[key] = original;
		}
		const original = saved.get("PI_MATRIX_DISABLED");
		if (original === undefined) delete process.env.PI_MATRIX_DISABLED;
		else process.env.PI_MATRIX_DISABLED = original;
	}
}

describe("the fork/resume env through the real spawn boundary", () => {
	beforeEach(() => {
		mock.spawn.mockReset();
		mock.spawn.mockReturnValue(fakeChild());
	});

	it("keeps the namespace identity keys and withholds every Matrix credential key", () => {
		withControlledEnv(() => {
			// Exactly what executeSpawnAgent builds for fork and resume alike
			// (spawn-worker.ts: buildSpawnEnv(parent.id, params.name, record.scope,
			// parentNamespaceAnchor(parent), config.parentRequests !== false)).
			const env = buildSpawnEnv("hub-parent", "forked", "task", "lead", true);
			expect(env.PI_PANOPTICON_NAMESPACE).toBe("lead"); // the dummies were spread in
			expect(env.MATRIX_ACCESS_TOKEN).toBe("fixture-dummy-matrix_access_token-value");
			spawnChild({ name: "forked", cwd: "/unused", args: [], env });
			const stripped = spawnOptionsOf().env;
			// Identity keys survive the strip: a forked or resumed worker stays
			// namespaced under its lead and suppression-eligible via PARENT_ID.
			expect(stripped).toMatchObject({
				PI_PANOPTICON_PARENT_ID: "hub-parent",
				PI_PANOPTICON_NAMESPACE: "lead",
				PI_PANOPTICON_SPAWN_NAME: "forked",
				PI_PANOPTICON_VISIBILITY: "scoped",
				PI_SUBAGENTS_PARENT_CHANNEL: "1",
			});
			// Credential/capability keys are withheld; the one designed
			// exception is the owning launcher's reply channel, provisioned only
			// because PARENT_ID is present (spawn-secret-boundary.test.ts pins the
			// unowned refusal — the fork/resume env cannot smuggle it in).
			for (const key of CHILD_CREDENTIAL_ENV_KEYS) {
				if (key === "PI_SUBAGENTS_PARENT_CHANNEL") continue;
				expect(stripped[key]).toBeUndefined();
			}
			expect(stripped.PI_SUBAGENTS_PARENT_CHANNEL).toBe("1");
			// Suppression-eligible by pi-matrix's own gate: the forked worker's
			// env carries no PI_MATRIX_DISABLED — the suppression comes from the
			// surviving PARENT_ID, so the human room stays the lead's even for
			// the child that inherited the full parent conversation.
			expect(stripped.PI_MATRIX_DISABLED).toBeUndefined();
			expect(isMatrixSuppressed(stripped)).toBe(true);
			// The caller's env object is not mutated either.
			expect(env.MATRIX_ACCESS_TOKEN).toBe("fixture-dummy-matrix_access_token-value");
		});
	});

	it("a resumed worker's env shape strips identically (same shared boundary)", () => {
		withControlledEnv(() => {
			const env = buildSpawnEnv("hub-parent", "worker", "task", "lead", true);
			spawnChild({ name: "worker", cwd: "/unused", args: [], env });
			const stripped = spawnOptionsOf().env;
			expect(stripped.PI_PANOPTICON_SPAWN_NAME).toBe("worker");
			for (const key of CHILD_CREDENTIAL_ENV_KEYS) {
				if (key === "PI_SUBAGENTS_PARENT_CHANNEL") continue;
				expect(stripped[key]).toBeUndefined();
			}
		});
	});
});
