import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { findCurrentAgentIdentity } from "../../lib/agent-identity.js";
import { agentBaseName } from "../../lib/agent-names.js";
import {
	PANOPTICON_PARENT_ID_ENV,
	PANOPTICON_SPAWN_NAME_ENV,
	SAFE_AGENT_NAME,
} from "../../lib/agent-registry.js";
import foamProjectWeb from "./foam.js";
import { callNative } from "./native.js";
import { createAttributed, getAttributedProvenance } from "./writer.js";

const id = Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER });
const offset = Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER });
const strict = { additionalProperties: false };
const request = Type.Union([
	Type.Object(
		{
			action: Type.Literal("create"),
			text: Type.String({ minLength: 1, maxLength: 16000 }),
		},
		strict,
	),
	Type.Object(
		{
			action: Type.Literal("search"),
			query: Type.String({ minLength: 1, maxLength: 256 }),
		},
		strict,
	),
	Type.Object({ action: Type.Literal("read"), work: id }, strict),
	Type.Object(
		{
			action: Type.Literal("span"),
			work: id,
			start: offset,
			end: offset,
			revision: Type.Optional(offset),
		},
		strict,
	),
	Type.Object({ action: Type.Literal("versions"), work: id }, strict),
	Type.Object({ action: Type.Literal("provenance"), work: id }, strict),
	Type.Object(
		{
			action: Type.Literal("link"),
			origin: id,
			destination: id,
			link_type: Type.Union(
				[
					"comment",
					"reference",
					"disagreement",
					"quotation",
					"see_also",
					"web",
					"trail",
				].map((v) => Type.Literal(v)),
			),
		},
		strict,
	),
	Type.Object({ action: Type.Literal("backlinks"), work: id }, strict),
	Type.Object(
		{
			action: Type.Literal("quote"),
			source_work: id,
			start: offset,
			end: offset,
		},
		strict,
	),
	Type.Object({ action: Type.Literal("reusers"), work: id }, strict),
]);

export default function projectWeb(pi: ExtensionAPI) {
	// Managed RPC workers inherit the lead's opt-in, not its rollout eligibility.
	if (
		process.env.PROJECT_WEB_ENABLED !== "1" ||
		process.env[PANOPTICON_PARENT_ID_ENV] !== undefined ||
		process.env[PANOPTICON_SPAWN_NAME_ENV] !== undefined
	)
		return;
	if (process.env.PROJECT_WEB_FOAM_BIN) return foamProjectWeb(pi);
	pi.registerTool({
		name: "project_web",
		label: "Project Web",
		description:
			"Shared Xudanu knowledge. Create a work, search, read current or historical spans, link works, find backlinks, quote a source span into a new work, or find reusers. Character offsets are zero-based and end-exclusive. No in-place replacement.",
		parameters: Type.Object({ request }, strict),
		async execute(_id, { request: op }, signal, _update, ctx) {
			const self = findCurrentAgentIdentity(
				ctx.sessionManager.getSessionFile(),
			);
			if (!self?.name || !SAFE_AGENT_NAME.test(self.name))
				throw Error("Project Web requires a session-matched Agent Hub name");
			const agent = agentBaseName(self);
			if ("start" in op && (op.end <= op.start || op.end - op.start > 16000))
				throw Error("Select a nonempty span of at most 16000 characters");
			let result: unknown;
			if (op.action === "create")
				result = await createAttributed(agent, op.text, signal);
			else if (op.action === "provenance")
				result = await getAttributedProvenance(agent, op.work, signal);
			else if (op.action === "quote") {
				// Validate the source before creating a new, attributed destination. Never insert into a caller-supplied work.
				await callNative(
					agent,
					"read_span",
					{ work: op.source_work, start: op.start, end: op.end },
					signal,
				);
				const work = (await createAttributed(
					agent,
					"\n\nComposition by reference",
					signal,
				)) as { work_id: number };
				if (!Number.isSafeInteger(work.work_id) || work.work_id < 1)
					throw Error("Xudanu did not return the new composition ID");
				try {
					result = await callNative(
						agent,
						"transclude",
						{
							source_work: op.source_work,
							start: op.start,
							end: op.end,
							into_work: work.work_id,
							at: 0,
						},
						signal,
					);
				} catch (error) {
					throw Error(
						`Composition xudanu://work/${work.work_id} was created; inspect it before retrying.`,
						{ cause: error },
					);
				}
			} else {
				const { action, ...args } = op;
				const native = {
					search: "search_works",
					read: "read_work",
					span: "read_span",
					versions: "get_version_info",
					link: "create_link",
					backlinks: "find_backlinks",
					reusers: "who_transcluded",
				} as const;
				result = await callNative(agent, native[action], args, signal);
			}
			const text = JSON.stringify(result);
			return {
				content: [
					{
						type: "text",
						text:
							text.length > 32000
								? `${text.slice(0, 32000)}\n[truncated; use a narrower search or span]`
								: text,
					},
				],
				details: undefined,
			};
		},
	});
}
