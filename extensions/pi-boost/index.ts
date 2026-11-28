/** KISS boost lease: switch model in-session, run framed prompt, restore on settle. */

import type {
	ExtensionAPI,
	ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { formatBoostMessage, parseBoostMode, recentUserProblem } from "./boost-modes.js";
import { openBoostSettingsOverlay } from "./boost-settings-overlay.js";
import {
	queueSaveBoostSetting,
	resolveBoostModel,
	resolveBoostThinkingLevel,
	resolveLeaseMinutes,
	resolveMaxYields,
} from "./boost-settings.js";
import {
	createLeaseState,
	leaseState,
	renewExpiredLease,
} from "./lease-state.js";
import type { BoostCandidateModel } from "./lease-state.js";
import { STATUS_LABELS, updateStatus } from "./lease-status.js";

function modelId(model: unknown): string {
	if (
		typeof model === "object" &&
		model !== null &&
		"provider" in model &&
		"id" in model
	) {
		return `${(model as { provider: string }).provider}/${(model as { id: string }).id}`;
	}
	return "unknown";
}

function findModel(
	ctx: ExtensionContext,
	targetId: string,
): BoostCandidateModel | undefined {
	return ctx.modelRegistry
		.getAvailable()
		.find((m) => modelId(m) === targetId) as BoostCandidateModel | undefined;
}

/** Auto-pick a text-capable boost model from the registry (first that differs from current). */
function autoPickBoostModel(
	ctx: ExtensionContext,
): BoostCandidateModel | undefined {
	const current = ctx.model ? modelId(ctx.model) : "";
	return ctx.modelRegistry
		.getAvailable()
		.filter((m) => m.input.includes("text"))
		.find((m) => modelId(m) !== current) as BoostCandidateModel | undefined;
}

export function createBoostExtension(): (pi: ExtensionAPI) => void {
	const lease = createLeaseState();

	return (pi: ExtensionAPI) => {
		let originalThinking: ReturnType<ExtensionAPI["getThinkingLevel"]> | undefined;
		let preparing: Promise<void> | undefined;
		let restoring: Promise<void> | undefined;
		let shuttingDown = false;

		function setThinking(level: ReturnType<ExtensionAPI["getThinkingLevel"]>): void {
			pi.setThinkingLevel(level);
			if (pi.getThinkingLevel() !== level) throw new Error(`model does not support thinking level ${level}`);
		}

		function restoreBaseline(): Promise<void> {
			if (restoring) return restoring;
			restoring = (async () => {
				const switched = await pi.setModel(lease.originalModel as never);
				if (!switched) throw new Error("model switch rejected");
				// Pi applies model-specific thinking defaults as part of setModel.
				if (originalThinking !== undefined) setThinking(originalThinking);
				originalThinking = undefined;
				lease.originalModel = undefined;
				lease.revertFailed = false;
			})().finally(() => { restoring = undefined; });
			return restoring;
		}

		// Restore the baseline only when the run is fully settled (after retries,
		// compaction, and queued follow-ups have drained).
		pi.on("agent_settled", async (_event, ctx) => {
			// An older run can settle while the boost model is still switching.
			if (shuttingDown || preparing || !lease.originalModel) return;
			try {
				await restoreBaseline();
				await updateStatus(ctx, lease);
			} catch (error) {
				lease.revertFailed = true;
				ctx.ui.notify(
					`Boost restore failed: baseline not fully restored. Run /boost reset to retry restoration. (${String(error)})`,
					"error",
				);
				await updateStatus(ctx, lease);
			}
		});

		// A session that ends mid-boost (reload, new, resume, quit) never settles,
		// so restore the baseline here rather than leaving the next session -- and
		// the process-wide lease -- pointing at the boost model. Best effort: the
		// UI may already be gone.
		pi.on("session_shutdown", async () => {
			shuttingDown = true;
			await preparing;
			if (!lease.originalModel) return;
			try {
				await restoreBaseline();
			} catch {
				lease.revertFailed = true;
			}
		});

		pi.registerCommand("boost", {
			description:
				"Boost a prompt with the boost model (default: verbatim prompt; /boost plan for a TODO plan; /boost challenge for anti-rut framing)",
			handler: async (args, ctx) => {
				const rest = args.trim();
				const leaseMinutes = await resolveLeaseMinutes();

				if (rest === "status") {
					const maxYields = await resolveMaxYields();
					const configured = (await resolveBoostModel()) ?? "auto";
					const current = modelId(ctx.model);
					const state =
						STATUS_LABELS[leaseState(lease, Date.now(), leaseMinutes * 60_000)];
					ctx.ui.notify(
						`Boost: ${state} · yields ${lease.yieldsUsed}/${maxYields} used · lease=${leaseMinutes}m · configured=${configured} · current=${current}`,
						"info",
					);
					await updateStatus(ctx, lease);
					return;
				}

				if (rest === "reset") {
					lease.yieldsUsed = 0;
					lease.startedAtMs = undefined;
					if (lease.revertFailed && lease.originalModel) {
						try {
							await restoreBaseline();
							ctx.ui.notify(
								"Boost lease reset: yields cleared and baseline restored.",
								"info",
							);
						} catch (error) {
							ctx.ui.notify(
								`Boost reset: baseline restore still failing (${String(error)}).`,
								"error",
							);
						}
					} else {
						ctx.ui.notify("Boost lease reset: yields cleared.", "info");
					}
					await updateStatus(ctx, lease);
					return;
				}

				if (renewExpiredLease(lease, Date.now(), leaseMinutes * 60_000)) {
					await updateStatus(ctx, lease);
				}

				if (rest === "settings" || rest === "") {
					await openBoostSettingsOverlay(ctx);
					await updateStatus(ctx, lease);
					return;
				}

				if (rest === "clear") {
					await queueSaveBoostSetting("model", "");
					ctx.ui.notify(
						"Boost model cleared (auto). Use /boost settings to pick a model.",
						"info",
					);
					return;
				}

				// Plain prompts are verbatim; plan/challenge opt into framing.
				const { mode, prompt } = parseBoostMode(rest);
				const resolvedPrompt = prompt || (await recentUserProblem(ctx)) || "";
				if (!resolvedPrompt) {
					ctx.ui.notify(
						"Boost denied: no prompt given and no recent user problem to work from.",
						"warning",
					);
					await updateStatus(ctx, lease);
					return;
				}

				const maxYields = await resolveMaxYields();
				const configuredId = await resolveBoostModel();
				const thinking = await resolveBoostThinkingLevel();

				// — Run boost: switch model, send framed prompt, restore on settle —
				if (shuttingDown) return;
				if (lease.revertFailed) {
					ctx.ui.notify(
						"Boost blocked: baseline restore failed. Run /boost reset to retry restoration.",
						"warning",
					);
					return;
				}

				if (preparing || lease.originalModel) {
					ctx.ui.notify(
						"Boost already active: a boost turn is in flight.",
						"warning",
					);
					return;
				}

				// An explicit human prompt grants a fresh lease; context-only modes
				// continue spending the existing budget.
				if (!prompt && lease.yieldsUsed >= maxYields) {
					ctx.ui.notify(
						`Boost denied: lease exhausted (${lease.yieldsUsed}/${maxYields} yields used). Supply /boost <prompt> or run /boost reset to start a new lease.`,
						"warning",
					);
					return;
				}

				const boostModel = configuredId
					? findModel(ctx, configuredId)
					: autoPickBoostModel(ctx);

				if (!boostModel) {
					ctx.ui.notify(
						`Boost denied: no boost model available (configured=${configuredId ?? "auto"}). Use /boost settings to pick a model.`,
						"warning",
					);
					return;
				}

				if (thinking !== undefined && !ctx.model) {
					ctx.ui.notify("Boost denied: select a baseline model before using boost thinking.", "warning");
					return;
				}

				const previousStartedAtMs = lease.startedAtMs;
				const previousYieldsUsed = lease.yieldsUsed;
				originalThinking = thinking === undefined ? undefined : pi.getThinkingLevel();
				lease.originalModel = ctx.model;
				let finishPreparation!: () => void;
				preparing = new Promise<void>((resolve) => { finishPreparation = resolve; });
				let switched = false;
				try {
					switched = await pi.setModel(boostModel as never);
					if (!switched) {
						originalThinking = undefined;
						lease.originalModel = undefined;
						ctx.ui.notify(
							`Boost denied: no auth configured for ${modelId(boostModel)}.`,
							"warning",
						);
						await updateStatus(ctx, lease);
						return;
					}
					if (shuttingDown) return;
					if (thinking !== undefined) setThinking(thinking);
					lease.startedAtMs = Date.now();
					lease.yieldsUsed = prompt ? 1 : lease.yieldsUsed + 1;

					const message = formatBoostMessage(mode, resolvedPrompt);
					const idle = typeof ctx.isIdle === "function" ? ctx.isIdle() : true;
					if (idle) {
						pi.sendUserMessage(message);
					} else {
						pi.sendUserMessage(message, { deliverAs: "followUp" });
					}
				} catch (error) {
					// Failed setup or dispatch consumes no yield; restore immediately.
					lease.yieldsUsed = previousYieldsUsed;
					lease.startedAtMs = previousStartedAtMs;
					if (lease.originalModel) {
						try {
							await restoreBaseline();
						} catch {
							lease.revertFailed = true;
						}
					}
					if (!switched && thinking === undefined) throw error;
					ctx.ui.notify(`Boost failed to dispatch: ${String(error)}`, "error");
				} finally {
					preparing = undefined;
					finishPreparation();
				}
				await updateStatus(ctx, lease);
			},
		});
	};
}
export default createBoostExtension();
