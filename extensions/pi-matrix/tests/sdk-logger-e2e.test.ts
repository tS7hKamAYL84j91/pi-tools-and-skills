/** Throwaway end-to-end check against the real matrix-js-sdk (no mocks). */
import { describe, expect, it, vi } from "vitest";

import loglevel from "loglevel";
import { silenceSdkGlobalLogger } from "../js-sdk-adapter.js";

describe("real sdk logging e2e", () => {
	it("keeps real SDK child timing out of the Pi status bar", async () => {
		const { logger } = await import("matrix-js-sdk/lib/logger.js");
		const debug = vi.spyOn(console, "debug").mockImplementation(() => {});
		try {
			const onLog = vi.fn();
			await silenceSdkGlobalLogger(onLog);
			const rtc = logger.getChild("[MatrixRTCSession !test:example.org m.call#ROOM]");
			rtc.debug("[Perf]: emit MatrixRTCSessionEvent.MembershipsChanged took 0ms");
			expect(debug).not.toHaveBeenCalled();
			rtc.warn("Connection lost");
			expect(onLog).toHaveBeenCalledWith("Connection lost", "warning");
		} finally {
			debug.mockRestore();
		}
	});

	it("rebuilds cached SDK loggers and redirects them to the current callback on reload", async () => {
		await import("matrix-js-sdk");
		const child = loglevel.getLogger("matrix-RoomStickyEvents");
		const originalFactory = loglevel.methodFactory;
		const old = vi.fn(), current = vi.fn();
		const debug = vi.spyOn(console, "debug").mockImplementation(() => {});
		try {
			await silenceSdkGlobalLogger(old);
			await silenceSdkGlobalLogger(current);
			child.debug("housekeeping");
			child.warn("SDK warning");
			expect(debug).not.toHaveBeenCalled();
			expect(old).not.toHaveBeenCalled();
			expect(current).toHaveBeenCalledWith("SDK warning", "warning");
			expect(loglevel.methodFactory).toBe(originalFactory);
		} finally { debug.mockRestore(); }
	});

	it("silences MatrixRTC child-logger debug and push-rule warns", async () => {
		const onLog: Array<[string, string]> = [];
		await silenceSdkGlobalLogger((message, level) => {
			onLog.push([message, level]);
		});

		// What matrix-js-sdk/runtime does for MatrixRTC sessions in rooms with
		// call traffic: a console-bound loglevel child logger under "matrix-…".
		const { logger } = await import("matrix-js-sdk/lib/logger.js");
		const rtc = logger.getChild("[MatrixRTCSession !fixture:example.invalid m.call#ROOM]");
		rtc.debug("No membership changes detected for room !9lC2CDN-juq6wsKC_ef7NVxfp3rss9e76GlfEgqMotc");
		rtc.info("Leaving call session");

		// PushProcessor reconciliation lines (warn via client logger path):
		logger.warn("Missing default global override push rule .m.rule.contains_display_name");
		logger.warn("Adding default global underride push rule .org.matrix.msc3914.rule.room.call");

		// A real warning must still reach the notify path.
		rtc.error("MembershipManager unrecoverable");
		expect(onLog).toEqual([["MembershipManager unrecoverable", "error"]]);
	});
});