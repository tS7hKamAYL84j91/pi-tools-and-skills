/** Logical `@name` and exact native `m.mentions` matching for shared rooms. */

import { isMxid, isPlainObject } from "./primitives.js";

const MENTION_RE = /(^|[^\w@/])@([a-zA-Z0-9][a-zA-Z0-9._-]*)/g;
const TRAILING_PUNCT_RE = /[.,;:!?)\]}'"]+$/;

export function extractMentions(body: string): string[] {
	if (!body) return [];
	const found: string[] = [];
	for (const [, , raw] of body.matchAll(MENTION_RE)) {
		const token = (raw ?? "").replace(TRAILING_PUNCT_RE, "").toLowerCase();
		if (token) found.push(token);
	}
	return found;
}

export function mentionsAgent(body: string, names: readonly string[], options: { all?: boolean } = {}): boolean {
	const declared = new Set(names.map((n) => n.trim().toLowerCase()).filter(Boolean));
	if (options.all !== false) declared.add("all");
	return extractMentions(body).some((token) => declared.has(token));
}

export function mentionedUserIds(content: unknown): string[] {
	if (!isPlainObject(content)) return [];
	const mentions = content["m.mentions"];
	if (!isPlainObject(mentions) || !Array.isArray(mentions.user_ids)) return [];
	return mentions.user_ids.filter((id): id is string => typeof id === "string" && id.length > 0);
}

/** Exact identity match only: never case-fold an MXID. */
export function addressesOwnUserIds(mentioned: readonly string[], ownUserIds: readonly string[]): boolean {
	if (!mentioned.length || !ownUserIds.length) return false;
	const own = new Set(ownUserIds.filter(isMxid));
	return own.size > 0 && mentioned.some((id) => own.has(id));
}
