import { beforeEach, expect, it, vi } from "vitest";
import { callNative } from "../../extensions/pi-project-web/native.js";
import {
	createAttributed,
	getAttributedProvenance,
} from "../../extensions/pi-project-web/writer.js";

vi.mock("../../extensions/pi-project-web/native.js", () => ({
	callNative: vi.fn(),
}));
const native = vi.mocked(callNative);
const created = { work_id: 42, uri: "xudanu://work/42", revision: 0 };
beforeEach(() => native.mockReset());

it.each([
	"Q",
	"parent/Worker",
])("atomically records exact Hub identity %s in revision zero", async (name) => {
	native.mockResolvedValueOnce(created);
	const signal = new AbortController().signal;
	const text =
		"Finding: α 🦜\n\nProject Web application provenance: not the adapter footer\n";
	const provenance = {
		schema: "project-web/hub-attribution/v1",
		hub_agent_name: name,
		revision: 0,
	};

	await expect(createAttributed(name, text, signal)).resolves.toEqual({
		...created,
		application_provenance: provenance,
	});
	expect(native.mock.calls).toEqual([
		[
			name,
			"create_work",
			{
				text: `${text}\n\nProject Web application provenance: ${JSON.stringify(provenance)}`,
			},
			signal,
		],
	]);
});

it("refuses invalid text, invalid identity and pre-canceled work without calling the bridge", async () => {
	await expect(createAttributed(" ", "finding")).rejects.toThrow(
		/Agent Hub name/,
	);
	await expect(createAttributed("parent/Worker\nQ", "finding")).rejects.toThrow(
		/Agent Hub name/,
	);
	await expect(createAttributed("Q", "")).rejects.toThrow(/Unicode text/);
	await expect(createAttributed("Q", "\ud800")).rejects.toThrow(/Unicode text/);
	await expect(
		createAttributed("Q", "finding", AbortSignal.abort()),
	).rejects.toMatchObject({ name: "AbortError" });
	expect(native).not.toHaveBeenCalled();
});

it("does not retry an ambiguous or failed create", async () => {
	native.mockResolvedValueOnce({ ...created, revision: 1 });
	await expect(createAttributed("Q", "finding")).rejects.toThrow(
		/may have committed/,
	);
	expect(native).toHaveBeenCalledTimes(1);
	native.mockRejectedValueOnce(Error("transport closed"));
	await expect(createAttributed("Q", "finding")).rejects.toThrow(
		"transport closed",
	);
	expect(native).toHaveBeenCalledTimes(2);
});

function upstream(revision: number, chars: number) {
	return {
		work_id: 42,
		prov: {
			entity: {
				document: {
					"prov:type": { $: "xudanu:Document" },
					"xudanu:revision": { $: String(revision) },
					"xudanu:charCount": { $: String(chars) },
				},
			},
			agent: { server: { "xudanu:displayName": { $: "unknown" } } },
		},
	};
}

it("separates the pinned creation claim from native PROV", async () => {
	const claim = {
		schema: "project-web/hub-attribution/v1",
		revision: 0,
		hub_agent_name: "parent/Worker",
	};
	const text = `β🦜\n\nProject Web application provenance: ${JSON.stringify(claim)}`;
	const end = [...text].length;
	const prov = upstream(0, end);
	native.mockResolvedValueOnce(prov).mockResolvedValueOnce({ text });
	await expect(getAttributedProvenance("Q", 42)).resolves.toEqual({
		...prov,
		application_provenance: claim,
		application_byline: null,
	});
	expect(native.mock.calls).toEqual([
		["Q", "get_prov", { work: 42 }, undefined],
		["Q", "read_span", { work: 42, start: 0, end, revision: 0 }, undefined],
	]);
});

const composition =
	'β🦜Composition by reference\n\nProject Web application provenance: {"schema":"project-web/hub-attribution/v1","revision":0,"hub_agent_name":"parent/Worker"}';

it("reports a composition's current footer only as an unverified byline", async () => {
	const prov = upstream(1, [...composition].length);
	native
		.mockResolvedValueOnce(prov)
		.mockResolvedValueOnce({ text: composition, truncated: false });
	await expect(getAttributedProvenance("Q", 42)).resolves.toEqual({
		...prov,
		application_provenance: null,
		application_byline: { hub_agent_name: "parent/Worker", verified: false },
	});
	expect(native.mock.calls).toEqual([
		["Q", "get_prov", { work: 42 }, undefined],
		["Q", "read_work", { work: 42 }, undefined],
	]);
});

it.each([
	{ text: `${composition}\nMore body`, truncated: false },
	{ text: composition, truncated: true },
])("does not mistake an earlier marker or a truncated reading for a byline", async (reading) => {
	const prov = upstream(1, [...reading.text].length);
	native.mockResolvedValueOnce(prov).mockResolvedValueOnce(reading);
	await expect(getAttributedProvenance("Q", 42)).resolves.toEqual({
		...prov,
		application_provenance: null,
		application_byline: null,
	});
});
