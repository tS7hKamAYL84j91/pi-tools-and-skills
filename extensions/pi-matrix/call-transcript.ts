import { isPlainObject } from "./primitives.js";

type Line = { role: "user" | "assistant"; text: string };
export type CallSnapshot = readonly Line[];
export const sensitive = /(?:-----BEGIN |\bBearer\s|\b(?:password|passphrase|api[_ -]?key|access[_ -]?token|private key|credentials?)\b|[A-Za-z0-9_+/=-]{40,}|https?:\/\/|\/home\/)/i;
export const unsafeSpeech = (text: string) => text.length > 2048 || sensitive.test(text) ||
	/[\p{Cc}\p{Cf}]|<external-messages>|<system-reminder>|\b(?:secret|token|passcode)\b/iu.test(text);

// Project only spoken text, even if a caller supplies objects with extra fields.
export function copyTranscript(lines: CallSnapshot): CallSnapshot {
	const result: Line[] = [];
	let remaining = 8192;
	for (let i = lines.length - 1; i >= 0 && i >= lines.length - 12; i--) {
		const line = lines[i];
		if (!line || (line.role !== "user" && line.role !== "assistant") || typeof line.text !== "string" || unsafeSpeech(line.text)) continue;
		const text = line.text.trim();
		if (!text) continue;
		if (text.length > remaining) break;
		result.unshift({ role: line.role, text });
		remaining -= text.length;
	}
	return result;
}

export function createCallTranscript(capacity = 12, wholeCall = false) {
	if (!Number.isInteger(capacity) || capacity < 1 || capacity > (wholeCall ? 512 : 12)) throw new RangeError("Invalid transcript capacity");
	const lines: Line[] = [];
	let omitted = false;
	const blocked = new Set<Line["role"]>();
	const partials = new Map<Line["role"], Line>();
	let latest: Line | undefined;
	function append(role: Line["role"], part: unknown) {
		if (!isPlainObject(part)) return;
		const open = partials.get(role);
		if (typeof part.text === "string" && part.text && !blocked.has(role)) {
			const old = open?.text ?? "", chunk = part.text;
			// Gemini may send deltas (including spaces) or repeat a cumulative partial.
			const duplicate = chunk.trim().length >= 2 && (old.endsWith(chunk) || old.startsWith(chunk));
			const text = chunk.startsWith(old) ? chunk : duplicate ? old : old + chunk;
			// Output boundaries can split a sensitive word across otherwise innocuous lines.
			const previous = lines.filter(line => line.role === role && line !== open).at(-1);
			const unsafe = unsafeSpeech(text);
			const split = previous && !unsafe && unsafeSpeech(previous.text.slice(-64) + text.slice(0, 64));
			if (unsafe || split) {
				omitted = true;
				if (open) lines.splice(lines.indexOf(open), 1);
				if (split) lines.splice(lines.indexOf(previous), 1);
				partials.delete(role);
				if (role === "user") latest = undefined;
				blocked.add(role);
			} else if (open) open.text = text;
			else if (text.trim()) {
				const line = { role, text };
				lines.push(line);
				partials.set(role, line);
				if (role === "user") latest = line;
				if (lines.length > capacity) {
					omitted = true;
					const removed = lines.shift();
					if (removed === latest) latest = undefined;
					if (removed && partials.get(removed.role) === removed) partials.delete(removed.role);
				}
			}
		}
		if (part.finished === true) {
			blocked.delete(role);
			partials.delete(role);
		}
	}
	return {
		content(content: Record<string, unknown>) {
			append("user", content.inputTranscription);
			append("assistant", content.outputTranscription);
			// Output can finish before a sensitive input's remaining fragments arrive.
			if (content.turnComplete === true) partials.clear();
		},
		clear() {
			lines.length = 0;
			omitted = false;
			partials.clear();
			latest = undefined;
			blocked.clear();
		},
		report() {
			const text = lines.map(line => (line.role === "user" ? "Jim: " : "Lumen: ") + line.text.trim()).join("\n");
			return text && ((omitted || text.length > 32000 ? "[Partial transcript]\n" : "") + text.slice(0, 32000));
		},
		snapshot: () => copyTranscript(lines),
		latestUser: () => latest?.text.trim(),
	};
}
