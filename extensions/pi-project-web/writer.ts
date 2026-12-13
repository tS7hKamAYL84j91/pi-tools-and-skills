import { callNative } from "./native.js";

const FOOTER = "\n\nProject Web application provenance: ";
const SCHEMA = "project-web/hub-attribution/v1";

function isHubName(name: unknown): name is string {
	return (
		typeof name === "string" && !!name.trim() && !/[\p{Cc}\p{Cs}]/u.test(name)
	);
}

/** The caller supplies the exact, session-matched Hub identity, never a tool argument. */
export async function createAttributed(
	name: string,
	text: string,
	signal?: AbortSignal,
): Promise<unknown> {
	if (!isHubName(name)) {
		throw Error("Project Web requires a valid Agent Hub name");
	}
	if (!text.length || /\p{Cs}/u.test(text))
		throw Error("Project Web requires nonempty Unicode text");
	signal?.throwIfAborted();

	// shortcut: v1.23.5 does not stamp the LLM name on create; switch only when native checked attribution works.
	// Write the attribution into immutable revision 0 in the same call as the text, not into upstream PROV.
	const application_provenance = {
		schema: SCHEMA,
		hub_agent_name: name,
		revision: 0,
	};
	const result = await callNative(
		name,
		"create_work",
		{
			text: `${text}${FOOTER}${JSON.stringify(application_provenance)}`,
		},
		signal,
	);
	if (
		typeof result !== "object" ||
		result === null ||
		!("work_id" in result) ||
		typeof result.work_id !== "number" ||
		!Number.isSafeInteger(result.work_id) ||
		result.work_id <= 0 ||
		!("revision" in result) ||
		result.revision !== 0
	) {
		throw Error(
			"Unexpected Xudanu create response. The write may have committed; inspect before retrying.",
		);
	}
	return { ...result, application_provenance };
}

/** Read the app claim from the pinned original, separately from native PROV. */
export async function getAttributedProvenance(
	name: string,
	work: number,
	signal?: AbortSignal,
): Promise<unknown> {
	type Entity = Record<string, { $?: string }>;
	const result = (await callNative(name, "get_prov", { work }, signal)) as {
		prov?: { entity?: Record<string, Entity> };
	} | null;
	const document = Object.values(result?.prov?.entity ?? {}).find(
		(entity) => entity["prov:type"]?.$ === "xudanu:Document",
	);
	const end = Number(document?.["xudanu:charCount"]?.$);
	// shortcut: MCP reports only the live length, so don't infer original attribution for works edited outside this adapter.
	if (
		document?.["xudanu:revision"]?.$ !== "0" ||
		!Number.isSafeInteger(end) ||
		end <= 0 ||
		end > 100_000
	) {
		const current = (await callNative(name, "read_work", { work }, signal)) as {
			text?: string;
			truncated?: boolean;
		} | null;
		const claim =
			current?.truncated === false ? readFooter(current.text) : null;
		return {
			...result,
			application_provenance: null,
			application_byline: claim
				? { hub_agent_name: claim.hub_agent_name, verified: false }
				: null,
		};
	}
	const original = (await callNative(
		name,
		"read_span",
		{ work, start: 0, end, revision: 0 },
		signal,
	)) as { text?: string } | null;
	return {
		...result,
		application_provenance: readFooter(original?.text),
		application_byline: null,
	};
}

function readFooter(text: string | undefined) {
	const index = text?.lastIndexOf(FOOTER) ?? -1;
	if (!text || index <= 0) return null;
	const line = text.slice(index + FOOTER.length);
	if (line.includes("\n")) return null;
	try {
		const claim = JSON.parse(line);
		if (
			claim?.schema === SCHEMA &&
			claim.revision === 0 &&
			isHubName(claim.hub_agent_name)
		) {
			return {
				schema: SCHEMA,
				revision: 0,
				hub_agent_name: claim.hub_agent_name,
			};
		}
	} catch {
		// An ordinary work can end with a marker that isn't an attribution record.
	}
	return null;
}
