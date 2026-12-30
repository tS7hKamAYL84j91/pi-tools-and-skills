import { isDeepStrictEqual } from "node:util";
import { Check } from "typebox/value";
import type { ContextEvent, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type, type Static } from "typebox";

export const EDIT = "pi-freehand:edit";
export const METER = "pi-freehand:meter";
const id = Type.String({ minLength: 1, maxLength: 128 });
export const request = Type.Union([
	Type.Object({ action: Type.Literal("inspect"), offset: Type.Optional(Type.Integer({ minimum: 0 })) }),
	Type.Object({ action: Type.Literal("shorten"), id, text: Type.String({ minLength: 1, maxLength: 8192 }) }),
	Type.Object({ action: Type.Literal("move"), id, before: id }),
	Type.Object({ action: Type.Literal("prune"), id }),
	Type.Object({ action: Type.Literal("restore"), id }),
	Type.Object({ action: Type.Literal("undo") }),
]);
type Request = Static<typeof request>;
type Message = ContextEvent["messages"][number];
type Row = { id: string; message: Message };
type Group = { id: string; rows: Row[]; hidden: boolean; section: number };

// A complete assistant call and all its replies move together. User, system,
// custom and incomplete exchanges are immovable boundaries.
function groups(rows: Row[]): Group[] {
	const result: Group[] = [];
	let section = 0;
	for (let i = 0; i < rows.length; i++) {
		const row = rows[i];
		if (!row || row.message.role !== "assistant") { section++; continue; }
		const ids = row.message.content.flatMap(c => c.type === "toolCall" ? [c.id] : []);
		const replies = rows.slice(i + 1, i + 1 + ids.length);
		const pending = new Set(ids);
		if (replies.some(r => r.message.role !== "toolResult" || !pending.delete(r.message.toolCallId)) || pending.size) {
			section++;
			continue;
		}
		result.push({ id: row.id, rows: [row, ...replies], hidden: false, section });
		i += replies.length;
	}
	return result;
}

function apply(view: Group[], op: Request): boolean {
	if (!("id" in op)) return false;
	const group = view.find(g => g.rows.some(r => r.id === op.id));
	if (!group) return false;
	if (op.action === "shorten") {
		const row = group.rows.find(r => r.id === op.id);
		if (!row || group.hidden) return false;
		const m = row.message;
		if (m.role !== "toolResult" && !(m.role === "assistant" && group.rows.length === 1)) return false;
		const text = `[Agent summary of ${row.id}] ${op.text}`;
		const content = [{ type: "text" as const, text }];
		if (JSON.stringify(content).length >= JSON.stringify(m.content).length) return false;
		row.message = { ...m, content };
	} else if (op.action === "move") {
		const dest = view.find(g => g.id === op.before);
		if (!dest || group === dest || group.section !== dest.section) return false;
		view.splice(view.indexOf(group), 1);
		view.splice(view.indexOf(dest), 0, group);
	} else {
		if (group.hidden === (op.action === "prune")) return false;
		group.hidden = op.action === "prune";
	}
	return true;
}

function preview(message: Message) {
	if (message.role !== "assistant" && message.role !== "toolResult") return "";
	return message.content.map(c => c.type === "text" ? c.text.slice(0, 160)
		: c.type === "toolCall" ? c.name : "").join(" ").slice(0, 160);
}

export function workingView(ctx: ExtensionContext, incoming?: ContextEvent["messages"]) {
	const sm = ctx.sessionManager;
	const rows = sm.buildSessionProjection().entries.flatMap(({sourceEntry, messages}) =>
		messages.map(message => ({ id: sourceEntry.id, message })));
	// Keep system boundaries for grouping, but Pi omits them from the context hook.
	const projected = rows.filter(r => r.message.role !== "system");
	const matches = incoming && isDeepStrictEqual(projected.map(r => r.message), incoming.slice(0, projected.length));
	if (matches) {
		for (const [i, message] of incoming.entries()) {
			const row = projected[i];
			if (!row) break;
			row.message = message;
		}
	}
	const branch = sm.getBranch();
	const stack: Request[] = [];
	const meters = new Map<string, string>();
	for (const entry of branch) {
		if (entry.type !== "custom") continue;
		if (entry.customType === EDIT) {
			const op = entry.data;
			if (!Check(request, op)) continue;
			if (op.action === "undo") stack.pop();
			else stack.push(op);
		} else if (entry.customType === METER) {
			const data = entry.data;
			if (data && typeof data === "object" && "after" in data && "line" in data &&
				typeof data.after === "string" && typeof data.line === "string") meters.set(data.after, data.line);
		}
	}
	const view = groups(rows.map(row => ({ ...row })));
	const slots = new Map(view.map(g => [g.id, { size: g.rows.length, section: g.section }]));
	for (const op of stack) apply(view, op);
	return {
		verified: matches ? new Map(view.flatMap(g => g.rows.map(r => [r.id, r.message] as const))) : undefined,
		check(op: Request, verified?: ReadonlyMap<string, Message>) {
			if (op.action === "inspect") {
				const start = op.offset ?? 0;
				let total = 0;
				const page = [];
				for (const g of view) {
					for (const r of g.rows) {
						if (total++ < start || page.length === 30) continue;
						const source = verified?.get(r.id);
						page.push({ id: r.id, group: g.id, section: g.section, hidden: g.hidden, role: r.message.role,
							preview: source && isDeepStrictEqual(source, r.message) ? preview(r.message) : undefined });
					}
				}
				return JSON.stringify({ total, rows: page });
			}
			if (!(op.action === "undo" ? stack.length : apply(view, op))) {
				throw new Error("Invalid Freehand edit. Inspect current IDs, groups and boundaries; summaries must be shorter.");
			}
		},
		messages() {
			// Do not undo changes by Pi or another extension. Preserve any appended live tail.
			if (!incoming || !matches) return;
			const result: Message[] = [];
			let next = 0;
			for (let i = 0; i < projected.length;) {
				const row = projected[i];
				if (!row) break;
				const slot = slots.get(row.id);
				if (!slot) { result.push(row.message); i++; continue; }
				const group = view[next++];
				if (!group || group.section !== slot.section) return;
				if (!group.hidden) {
					result.push(...group.rows.map(r => r.message));
					const last = group.rows.at(-1);
					const line = last && meters.get(last.id);
					if (line && last) result.push({ role: "custom", customType: METER, display: false,
						content: line, timestamp: last.message.timestamp });
				}
				i += slot.size;
			}
			return result.concat(incoming.slice(projected.length));
		},
	};
}
