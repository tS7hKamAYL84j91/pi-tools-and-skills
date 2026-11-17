/** Fixed child-side guard: CLI fuzzy matching must not change an explicit route. */
export default function standingBootstrapGuard(pi) {
	const expected = process.env.PI_STANDING_EXPECTED_MODEL;
	if (!expected) return;
	const matches = (ctx) => ctx.model && `${ctx.model.provider}/${ctx.model.id}` === expected;
	const refuse = (ctx) => {
		ctx.ui.notify("Standing bootstrap refused: selected model did not exactly match the requested route.", "error");
		process.exitCode = 1;
		ctx.shutdown();
	};
	pi.on("session_start", (_event, ctx) => { if (!matches(ctx)) refuse(ctx); });
	// Input is a real gate, unlike notification hooks: a deferred shutdown must
	// never allow the supplied initial prompt to run on a substituted model.
	pi.on("input", (_event, ctx) => {
		if (!matches(ctx)) { refuse(ctx); return { action: "handled" }; }
	});
}
