/**
 * Reply correlation tests (fake adapter).
 *
 * A GM answer should be thread-correlated to the message it answers, using the
 * same event id the model saw from message_read. Correlation is descriptive —
 * it is not authentication and grants nothing. Tests also pin that a message
 * the agent never saw (dropped by ingress limits) is never replied to.
 */

import { describe, expect, it, vi } from "vitest";

import type {
	MatrixAdapterCallbacks,
	MatrixClientAdapter,
	MatrixInboundEvent,
} from "../adapter.js";
import { MatrixBridgeClient } from "../client.js";
import { markdownToMatrixContent } from "../markdown.js";
import { MatrixTransport } from "../transport.js";
import type { MatrixConfig } from "../types.js";

const HOME = "matrix.example.net";
const JIM = `@jim:${HOME}`;
const BOT = `@coas-bot:${HOME}`;
const ROOM = "!gm-one:matrix.example.net";
const SHARED = "!shared:matrix.example.net";

function makeConfig(): MatrixConfig {
	return {
		homeserver: `https://${HOME}`,
		userId: BOT,
		roomId: ROOM,
		sharedRoomId: SHARED,
		mentionNames: ["gm-one"],
		accessToken: "dummy-fixture-token",
		storagePath: "/tmp/fake-sync",
		attachmentCachePath: "/tmp/fake-attachments",
		maxAttachmentBytes: 1024,
		allowedMimePrefixes: [],
		channelLabel: "matrix",
		trustedSenders: [JIM],
		allowAnySender: false,
		ingress: { maxBuffer: 1, overflowPolicy: "drop-newest" },
	};
}

function makeAdapter() {
	const adapter = {
		callbacks: undefined as unknown as MatrixAdapterCallbacks,
		sent: [] as Array<{ roomId: string; content: Record<string, unknown> }>,
		crypto: null,
		async start(_config: MatrixConfig, callbacks: MatrixAdapterCallbacks) {
			adapter.callbacks = callbacks;
		},
		async stop() {},
		async joinRoom() {},
		async leaveRoom() {},
		async sendMessage(roomId: string, content: Record<string, unknown>) {
			adapter.sent.push({ roomId, content });
			return { eventId: `$sent-${adapter.sent.length}` };
		},
		isConnected: () => true,
		async emit(event: Partial<MatrixInboundEvent> & { roomId: string; eventId: string }) {
			await adapter.callbacks.onMessage({
				roomId: event.roomId,
				sender: event.sender ?? JIM,
				eventId: event.eventId,
				timestampMs: event.timestampMs ?? Date.now(),
				content: event.content ?? { msgtype: "m.text", body: `hello ${event.eventId}` },
				isHistorical: event.isHistorical ?? false,
				isLocalEcho: event.isLocalEcho ?? false,
			});
		},
	};
	return adapter;
}

type Adapter = ReturnType<typeof makeAdapter>;

async function start(adapter: Adapter, config = makeConfig()) {
	const client = new MatrixBridgeClient(config, adapter as unknown as MatrixClientAdapter);
	const transport = new MatrixTransport(client, "matrix", { maxBuffer: 1, overflowPolicy: "drop-newest" });
	await client.start((msg) => transport.pushInbound(msg));
	return transport;
}

const PEER = { id: "p", name: "jim", pid: 1, cwd: "/", model: "x", startedAt: 0, heartbeat: 0, status: "running" as const };

describe("matrix reply correlation", () => {
	it("threads one reply to the message that was read, then stops threading", async () => {
		const adapter = makeAdapter();
		const transport = await start(adapter);

		await adapter.emit({ roomId: ROOM, eventId: "$jim:1", content: { msgtype: "m.text", body: "question" } });
		const read = transport.receive("gm-one");
		expect(read.map((m) => m.id)).toEqual(["$jim:1"]);

		await transport.send(PEER, "gm-one", "answer");
		expect(adapter.sent).toHaveLength(1);
		expect(adapter.sent[0]?.roomId).toBe(ROOM);
		expect(adapter.sent[0]?.content).toMatchObject({
			"m.relates_to": { "m.in_reply_to": { event_id: "$jim:1" } },
		});

		// A later proactive message is not falsely threaded to the old question.
		await transport.send(PEER, "gm-one", "follow-up");
		expect(adapter.sent[1]?.content).not.toHaveProperty("m.relates_to");
	});

	it("never threads to a message the agent did not receive", async () => {
		const adapter = makeAdapter();
		const transport = await start(adapter);

		await adapter.emit({ roomId: ROOM, eventId: "$kept:1" });
		await adapter.emit({ roomId: SHARED, eventId: "$dropped:2", content: { msgtype: "m.text", body: "@gm-one question" } });
		expect(transport.limiterCounters().overflowed).toBe(1);
		expect(transport.receive("gm-one").map((m) => m.id)).toEqual(["$kept:1"]);
		await adapter.emit({ roomId: SHARED, eventId: "$unread:3", content: { msgtype: "m.text", body: "@gm-one new question" } });

		await transport.send(PEER, "gm-one", "answer");
		expect(adapter.sent[0]?.roomId).toBe(ROOM);
		expect(adapter.sent[0]?.content).toMatchObject({
			"m.relates_to": { "m.in_reply_to": { event_id: "$kept:1" } },
		});
	});

	it("claims a shared-room reply target only once across overlapping sends", async () => {
		const adapter = makeAdapter();
		const send = adapter.sendMessage;
		let release = () => {};
		const held = new Promise<void>((resolve) => { release = resolve; });
		vi.spyOn(adapter, "sendMessage").mockImplementationOnce(async (...args) => {
			await held;
			return send(...args);
		});
		const transport = await start(adapter);
		await adapter.emit({ roomId: SHARED, eventId: "$question", content: { msgtype: "m.text", body: "@gm-one question" } });
		expect(transport.receive("gm-one").map((m) => m.id)).toEqual(["$question"]);
		const first = transport.replyToEvent("shared answer", "$question");
		const second = transport.send(PEER, "gm-one", "private update");
		release();
		expect((await Promise.all([first, second])).every((receipt) => receipt.accepted)).toBe(true);
		expect((await transport.replyToEvent("duplicate", "$question")).accepted).toBe(false);
		expect(adapter.sent.find(({ roomId }) => roomId === ROOM)?.content).toMatchObject({ body: "private update" });
		expect(adapter.sent.find(({ roomId }) => roomId === SHARED)?.content).toMatchObject({
			body: "shared answer", "m.relates_to": { "m.in_reply_to": { event_id: "$question" } },
		});
	});

	it("refuses an unthreaded send when only a shared room is configured", async () => {
		const adapter = makeAdapter();
		const transport = await start(adapter, { ...makeConfig(), roomId: undefined });
		await adapter.emit({ roomId: SHARED, eventId: "$question", content: { msgtype: "m.text", body: "@gm-one question" } });
		expect(transport.receive("gm-one").map((m) => m.id)).toEqual(["$question"]);
		expect(await transport.replyToEvent("shared answer", "$question")).toMatchObject({ accepted: true });
		expect(await transport.send(PEER, "gm-one", "private update")).toMatchObject({ accepted: false, error: expect.stringContaining("private Matrix room") });
		expect(adapter.sent.map(({ roomId }) => roomId)).toEqual([SHARED]);
	});

	it("does not redirect unrelated sends and rejects stale or replayed group replies", async () => {
		const adapter = makeAdapter();
		const transport = await start(adapter);
		for (const eventId of ["$first", "$second"]) {
			await adapter.emit({ roomId: SHARED, eventId, content: { msgtype: "m.text", body: "@gm-one hello" } });
			transport.receive("");
		}
		expect((await transport.send(PEER, "gm-one", "private update")).accepted).toBe(true);
		expect((await transport.replyToEvent("late", "$second")).accepted).toBe(false);
		expect(adapter.sent.map(m => m.roomId)).toEqual([ROOM]);
		expect(adapter.sent[0]?.content).not.toHaveProperty("m.relates_to");
	});

	it.each([true, false])("clears group target before attachment attempt (success=%s)", async success => {
		const adapter = makeAdapter();
		const transport = await start(adapter);
		await adapter.emit({ roomId: SHARED, eventId: "$group", content: { msgtype: "m.text", body: "@gm-one hello" } });
		transport.receive("");
		const outbound = await import("../outbound.js");
		const upload = vi.spyOn(outbound, "sendMatrixAttachment");
		try {
			if (success) upload.mockResolvedValue({ eventId: "$private-file" });
			else upload.mockRejectedValue(new Error("failed"));
			expect((await transport.sendAttachment("", "file.png")).accepted).toBe(success);
			expect((await transport.replyToEvent("stale", "$group")).accepted).toBe(false);
			expect((await transport.send(PEER, "gm-one", "private caption")).accepted).toBe(true);
			expect(adapter.sent.map(m => m.roomId)).toEqual([ROOM]);
		} finally { upload.mockRestore(); }
	});

	it("orders bound delivery and ignores unaddressed group drift without an admission request", async () => {
		const adapter = makeAdapter();
		const sharedMembers = [BOT, JIM, "@third:test"];
		const client = new MatrixBridgeClient({ ...makeConfig(), mentionUserIds: [BOT], privateBinding: { backend: "test", deviceId: "BOT", sharedMembers } }, adapter);
		const seen: string[] = [];
		await client.start(msg => { seen.push(msg.eventId); });
		const state = [
			{ type: "m.room.join_rules", state_key: "", content: { join_rule: "invite" } },
			...[BOT, JIM].map(state_key => ({ type: "m.room.member", state_key, content: { membership: "join" } })),
		];
		let release!: (response: Response) => void;
		const slow = new Promise<Response>(resolve => { release = resolve; });
		const request = vi.fn().mockReturnValueOnce(slow).mockImplementation(() => Promise.resolve(Response.json(state)));
		vi.stubGlobal("fetch", request);
		try {
			await adapter.emit({ roomId: SHARED, eventId: "$ignored" });
			await adapter.emit({ roomId: SHARED, eventId: "$empty", content: { msgtype: "m.text", body: "", "m.mentions": { user_ids: [BOT] } } });
			expect(request).not.toHaveBeenCalled();
			const first = adapter.emit({ roomId: ROOM, eventId: "$one" });
			const second = adapter.emit({ roomId: ROOM, eventId: "$two" });
			await new Promise(resolve => setImmediate(resolve));
			expect(seen).toEqual([]);
			release(Response.json(state));
			await Promise.all([first, second]);
			expect(seen).toEqual(["$one", "$two"]);
			await expect(adapter.emit({ roomId: SHARED, eventId: "$drift", content: { msgtype: "m.text", body: "@gm-one hello" } })).rejects.toThrow();
			expect(seen).toEqual(["$one", "$two"]);
		} finally { vi.unstubAllGlobals(); }
	});

	it("keeps the plain text content intact alongside the relation", () => {
		const content = markdownToMatrixContent("**done**", { inReplyTo: "$x:1" });
		expect(content.body).toContain("done");
		expect(content.formatted_body).toContain("<strong>done</strong>");
		expect(content["m.relates_to"]).toEqual({ "m.in_reply_to": { event_id: "$x:1" } });
		expect(markdownToMatrixContent("plain")).not.toHaveProperty("m.relates_to");
	});
});
