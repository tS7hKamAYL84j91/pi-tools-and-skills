/**
 * Hub messaging wiring: the Agent Hub extension must opt the human chat
 * channel into mid-run steering.
 *
 * The delivery unit tests construct `MessagingCore` with their own
 * `busySteerChannels` config, so they stay green if the extension entrypoint
 * stops passing one. Measured on `b3cbdde + de81631`: reverting the opt-in line
 * in `extensions/pi-agent-hub/index.ts` left `messaging-delivery.test.ts`
 * 18/18 green, i.e. a silently disabled busy-Matrix steer. This test loads the
 * real entrypoint with only the messaging factory mocked and pins the exact
 * fail-closed wiring: the rendered label is `matrix`, and no other channel is
 * steered mid-run.
 */

import {
	createEventBus,
	type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";

interface CapturedConfig {
	busySteerChannels?: readonly string[];
	[key: string]: unknown;
}

const captured = vi.hoisted(() => ({
	configs: [] as CapturedConfig[],
}));

vi.mock("../../extensions/pi-agent-hub/messaging/messaging.js", () => ({
	createMessaging: (config: CapturedConfig) => {
		captured.configs.push(config);
		return () => ({
			init() {},
			pokePending() {},
			drainAll() {
				return [];
			},
			dispose() {},
		});
	},
}));

import panopticonExtension from "../../extensions/pi-agent-hub/index.js";

/** Registration-time ExtensionAPI surface; handlers are never executed here. */
function fakeApi(): ExtensionAPI {
	const api = {
		events: createEventBus(),
		registerTool() {},
		registerCommand() {},
		registerShortcut() {},
		registerFlag() {},
		on() {},
		getFlag() {
			return undefined;
		},
		getSessionName() {
			return "fixture-hub";
		},
		sendMessage() {},
		sendUserMessage() {},
	};
	return api as unknown as ExtensionAPI;
}

describe("Agent Hub messaging wiring", () => {
	it("steers a busy run for the rendered human chat channel only", () => {
		captured.configs.length = 0;
		panopticonExtension(fakeApi());
		expect(captured.configs).toHaveLength(1);
		// Exactly the rendered channel label: agent mail keeps the idle boundary,
		// so a peer cannot redirect an autonomous run (fail closed by construction).
		expect(captured.configs[0]?.busySteerChannels).toEqual(["matrix"]);
	});
});
