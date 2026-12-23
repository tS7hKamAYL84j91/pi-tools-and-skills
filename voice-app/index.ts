import { startVoiceApp } from "../lib/voice-app.ts";

export { startVoiceApp };

if (import.meta.main) {
	const [mode, bundle, directory] = process.argv.slice(2);
	if (mode === "--demo" && process.argv.length === 3) {
		const { demo } = await import("./demo.ts");
		await demo(startVoiceApp);
	} else if ((mode === "--local-readback" || mode === "--reviewed" || mode === "--pi-local") && bundle && directory && process.argv.length === 5) {
		if (mode === "--pi-local" && !(await import("./pi-local.ts")).hasPiVoiceEnvironment()) {
			console.error('Use env -i PATH="$PATH" HOME=/nonexistent PI_OFFLINE=1 node voice-app/index.ts --pi-local <bundle> <directory>');
			process.exitCode = 1;
		} else {
			const { launchLocal } = await import("./local.ts");
			try { await launchLocal(startVoiceApp, bundle, directory, mode); }
			catch {
				console.error("Local voice unavailable. Check consent, the trusted engine bundle and the desktop link.");
				process.exitCode = 1;
			}
		}
	} else {
		console.error("Usage: node voice-app/index.ts --demo | (--reviewed | --local-readback | --pi-local) <absolute-engine-dir> <desktop-dir>");
		process.exitCode = 2;
	}
}
