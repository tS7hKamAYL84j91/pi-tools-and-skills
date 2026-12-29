import { expect, it, vi } from "vitest";
import { affirmative, proposals, spokenTask, spokenWork } from "../spoken-work.js";

const signal = new AbortController().signal;
const loud = new Int16Array(320).fill(900), quiet = new Int16Array(320);
function speak(gate: ReturnType<typeof spokenWork>) {
	for (let i = 0; i < 20; i++) gate.mic(loud);
	for (let i = 0; i < 22; i++) gate.mic(quiet);
}
function question(gate: ReturnType<typeof spokenWork>, text = proposals.roster) {
	gate.expect(proposals.roster);
	gate.content({ outputTranscription: { text }, modelTurn: { parts: [{ inlineData: { data: "audio" } }] } });
	gate.content({ turnComplete: true });
	gate.playout();
}
it("limits natural language to an exact existing task or unqualified confirmation", () => {
	expect(spokenTask("Could you check who is in our private room?")).toBe("roster");
	expect(spokenTask("Please ask Q to check voice readiness.")).toBe("readiness");
	for (const text of ["Don't check the private room membership", "Ask Q to check voice readiness and restart", "Yes, but wait", "not yes", "yes? no", "yes and share it"]) {
		expect(spokenTask(text)).toBeUndefined();
		expect(affirmative(text)).toBe(false);
	}
});
it("requires a matching local segment and clears the verifier's copy", async () => {
	const verify = vi.fn(async ({ expected }: { expected: string; pcm: Buffer }) => expected === "check our private room membership");
	const gate = spokenWork(verify, "call", signal);
	speak(gate);
	expect(await gate.check("Check our private room membership.", false, signal)).toBe(true);
	expect(verify.mock.calls[0]![0].pcm.some(Boolean)).toBe(false);
	expect(await gate.check("Check our private room membership.", false, signal)).toBe(false);
});
it.each(["no proposal", "wrong readback", "talkover", "different local", "retraction", "cancel", "clean"])("binds confirmation: %s", async test => {
	const gate = spokenWork(async ({ expected }) => test !== "different local" && expected === "go on then", "call", signal);
	if (test === "talkover") {
		gate.expect(proposals.roster);
		speak(gate);
		gate.content({ outputTranscription: { text: proposals.roster }, modelTurn: { parts: [{ inlineData: { data: "audio" } }] }, turnComplete: true });
		gate.playout();
	} else if (test !== "no proposal") question(gate, test === "wrong readback" ? proposals.readiness : proposals.roster);
	speak(gate);
	const check = gate.check("Go on, then.", true, signal);
	if (test === "retraction") gate.mic(loud);
	if (test === "cancel") gate.reset();
	expect(await check).toBe(test === "clean");
});
