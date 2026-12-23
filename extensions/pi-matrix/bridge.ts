/** Matrix MXID localpart extraction (`@jim:matrix.org` -> `jim`). */

export function mxidLocalpart(mxid: string | undefined): string {
	if (!mxid) return "unknown";
	const raw = mxid.startsWith("@") ? mxid.slice(1) : mxid;
	const colon = raw.indexOf(":");
	return (colon === -1 ? raw : raw.slice(0, colon)) || "unknown";
}
