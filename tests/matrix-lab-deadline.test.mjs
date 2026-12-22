import test from "node:test";
import assert from "node:assert/strict";
import { createHook } from "node:async_hooks";
import { setImmediate as tick } from "node:timers/promises";
import { ActionScheduler } from "matrix-js-sdk/lib/matrixrtc/MembershipManagerActionScheduler.js";
import { MembershipManager } from "matrix-js-sdk/lib/matrixrtc/MembershipManager.js";
import { sleep } from "matrix-js-sdk/lib/utils.js";
import { isLabRtcDeadline } from "./matrix-lab-config.mjs";

test("only abandoned RTC scheduler sleeps and leave watchdogs match (no network)", async () => {
	const seen = [];
	const hook = createHook({ init(_id, type, _trigger, timer) {
		if (type === "Timeout" && timer._idleTimeout >= 7000) {
			seen.push([timer, isLabRtcDeadline(new Error().stack ?? "")]);
		}
	} }).enable();
	try {
		const scheduler = new ActionScheduler(async () => ({ insert: [{ ts: Date.now() + 30000, type: "fixture" }] }),
			{ getChild() { return this; }, info() {}, debug() {}, warn() {}, error() {} });
		const run = scheduler.startWithJoin();
		await tick();
		scheduler.wakeup({ replace: [] });
		await run;
		const stub = Object.assign(Object.create(MembershipManager.prototype), { scheduler: { running: true, initiateLeave() {} } });
		const leave = stub.leave(8000);
		stub.leavePromiseResolvers.resolve(true);
		assert(await leave);
		void sleep(9000); // A generic SDK timer must not match.
		assert.deepEqual(seen.map(([, match]) => match), [true, true, false]);
	} finally {
		hook.disable();
		for (const [timer] of seen) clearTimeout(timer);
	}
});
