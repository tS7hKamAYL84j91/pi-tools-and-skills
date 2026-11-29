import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import * as z from "zod/v4";
import { assertPrivateFileForRead } from "./private-local-mode.ts";

export function agyPaneDescriptorPaths(declaration = process.env.PI_PANOPTICON_EXTERNAL_DESCRIPTOR_FILES): string[] {
	if (declaration === undefined) return [];
	const paths: unknown = JSON.parse(declaration);
	if (!Array.isArray(paths) || paths.length > 32 || !paths.every((path): path is string => typeof path === "string" && isAbsolute(path) && path.length <= 4096)) {
		throw new Error("Invalid operator descriptor list");
	}
	return paths;
}

const label = z.string().regex(/^[a-z0-9](?:[a-z0-9._-]{0,62}[a-z0-9])?$/).refine((value) => !value.includes(".."));
const binding = z.strictObject({
	version: z.literal(1),
	workspaceRoot: z.string().max(4096).refine((value) => isAbsolute(value) && resolve(value) === value),
	scope: label,
	role: z.enum(["lead", "sidekick"]),
	name: label,
	externalId: z.string().regex(/^ext-[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/),
}).refine(({ role, name, scope }) => (role === "lead") === (name === scope));

/** Only the operator may supply the path; never discover descriptors in a workspace. */
export function readAgyPaneDescriptor(path: string) {
	if (!isAbsolute(path) || resolve(path) !== path) throw new Error("Path must be absolute and canonical");
	assertPrivateFileForRead(path);
	const parentDir = dirname(path);
	const parent = lstatSync(parentDir);
	if (realpathSync(parentDir) !== parentDir || !parent.isDirectory() || parent.uid !== process.getuid?.() || (parent.mode & 0o7777) !== 0o700) throw new Error("Descriptor parent must be owned and private");
	const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	try {
		const file = fstatSync(fd);
		if (!file.isFile() || file.uid !== parent.uid || file.nlink !== 1 || (file.mode & 0o7777) !== 0o600 || file.size > 4096) throw new Error("Descriptor must be an owned, private regular file");
		const bytes = Buffer.alloc(4097);
		let length = 0;
		while (length < bytes.length) {
			const count = readSync(fd, bytes, length, bytes.length - length, null);
			if (!count) break;
			length += count;
		}
		if (length > 4096) throw new Error("Descriptor exceeds size limit");
		const descriptor = binding.parse(JSON.parse(bytes.subarray(0, length).toString("utf8")));
		const { workspaceRoot } = descriptor;
		const within = relative(workspaceRoot, path);
		if (!isAbsolute(within) && within !== ".." && !within.startsWith(`..${sep}`)) throw new Error("Descriptor must be outside the workspace");
		if (realpathSync(workspaceRoot) !== workspaceRoot || !statSync(workspaceRoot).isDirectory()) throw new Error("Workspace must be a canonical directory");
		return descriptor;
	} finally {
		closeSync(fd);
	}
}
