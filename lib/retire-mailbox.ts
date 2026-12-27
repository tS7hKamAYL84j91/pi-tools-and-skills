import { randomUUID } from "node:crypto";
import { readdirSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";

/** Detach before checking emptiness so a concurrent delivery cannot be deleted. */
export function retireMailbox(root: string, id: string): boolean {
	if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(id)) return false;
	const retired = join(root, `.recovery-${id}-${randomUUID()}`);
	try {
		renameSync(join(root, id), retired);
		try {
			// Includes quarantined entries. Never replay them into a different session.
			if (readdirSync(join(retired, "inbox", "new")).length) return true;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") return true;
		}
		rmSync(retired, { recursive: true, force: true });
		return true;
	} catch {
		return false;
	}
}
