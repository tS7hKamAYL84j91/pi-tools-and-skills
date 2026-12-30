export const MAX_FRAME_BYTES = 26 * 1024;

export function isFederationAddress(value: unknown): value is string {
	return typeof value === "string" && /^[a-z0-9][a-z0-9-]{0,31}\/[a-z0-9][a-z0-9-]{0,31}$/.test(value);
}

export function isFederationText(value: unknown): value is string {
	return typeof value === "string" && value.length > 0 && Buffer.byteLength(value) <= 4096;
}

export function hasFields(value: unknown, fields: readonly string[]): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value) &&
		Object.keys(value).length === fields.length && fields.every((key) => Object.hasOwn(value, key));
}

export function isFederationReference(value: unknown): value is string {
	return typeof value === "string" && /^\d{1,16}-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.json$/.test(value);
}

export function parseFrame(value: unknown) {
	if (!hasFields(value, ["version", "to", "reference", "text"]) || value.version !== 1 ||
		!isFederationAddress(value.to) || !isFederationReference(value.reference) ||
		!isFederationText(value.text)) throw new Error("invalid federation frame");
	return { to: value.to, reference: value.reference, text: value.text };
}
