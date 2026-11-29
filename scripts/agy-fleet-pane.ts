import { readAgyPaneDescriptor } from "../lib/agy-pane-descriptor.ts";

const [operation, path, extra] = process.argv.slice(2);
if (operation !== "--check-config" || !path || extra !== undefined) {
	process.stderr.write("Usage: agy-fleet-pane --check-config <absolute descriptor> (validation only; launch is not enabled)\n");
	process.exitCode = 2;
} else {
	try {
		readAgyPaneDescriptor(path);
		process.stdout.write('{"status":"descriptor_valid","version":1}\n');
	} catch {
		process.stderr.write("Invalid agy pane descriptor: check private file, version, workspace, role, name and external ID.\n");
		process.exitCode = 2;
	}
}
