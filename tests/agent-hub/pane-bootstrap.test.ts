import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, expect, it } from "vitest";

interface BootstrapModule {
	prepareStandingBootstrap(
		name: string,
		lead: Record<string, unknown>,
		options: Record<string, unknown>,
		roots: { userDir: string; sessionDir: string },
	): { args: string[]; verify(lead: Record<string, unknown>): void };
	creationOptionsSchema: { safeParse(v: unknown): { success: boolean } };
}

const { prepareStandingBootstrap, creationOptionsSchema } = (await import(
	pathToFileURL(resolve("agent-hub-pane/pi-agents-pane-bootstrap.mjs")).href
)) as BootstrapModule;

let root: string;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), "pane-bootstrap-")); });
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

function makeFixtures() {
	const userDir = join(root, "profiles");
	const sessionDir = join(root, "children");
	const lead: { model: string; sessionId: string | null; navigation: Record<string, unknown> } = {
		model: "fixture/model",
		sessionId: null,
		navigation: { cwd: root },
	};
	return { userDir, sessionDir, roots: { userDir, sessionDir }, lead };
}

it("loads the real standalone Node seam and leaves default New unchanged", () => {
	const { lead, roots } = makeFixtures();
	expect(prepareStandingBootstrap("worker", lead, {}, roots).args).toEqual([]);
});

it("uses private bootstrap files, exact model argv and profile tool restrictions", () => {
	const { userDir, lead, roots } = makeFixtures();
	mkdirSync(userDir);
	writeFileSync(join(userDir, "reviewer.md"), "---\nname: reviewer\ndescription: review\ntools: read, grep\nmodel: fixture/model:tag\n---\nReview only.");
	const b = prepareStandingBootstrap("worker", lead, { profile: "reviewer", initial_prompt: "Inspect the fixture carefully." }, roots);
	const promptPath = b.args[b.args.indexOf("--append-system-prompt") + 1] ?? "";
	const initialPath = (b.args.find((a) => a.startsWith("@")) ?? "").slice(1);
	const sessionPath = b.args[b.args.indexOf("--session") + 1] ?? "";
	expect(b.args).toEqual(expect.arrayContaining(["--provider", "fixture", "--model", "model:tag", "--tools", "read,grep"]));
	expect(b.args.join(" ")).not.toContain("Inspect the fixture");
	expect(readFileSync(promptPath, "utf8")).toContain("Review only.");
	expect(readFileSync(initialPath, "utf8")).toBe("Inspect the fixture carefully.");
	expect(statSync(promptPath).mode & 511).toBe(0o600);
	expect(statSync(sessionPath).mode & 511).toBe(0o600);
});

it("clones the published active branch even when it is not the last disk branch", () => {
	const { lead, roots } = makeFixtures();
	const p = SessionManager.create(root, join(root, "parent"));
	const first = p.appendMessage({ role: "user", content: "first", timestamp: 1 });
	const active = p.appendMessage({ role: "user", content: "active", timestamp: 2 });
	p.branch(first);
	p.appendMessage({ role: "user", content: "other disk branch", timestamp: 3 });
	p.branch(active);
	const sessionFile = p.getSessionFile() ?? "";
	chmodSync(sessionFile, 0o600);
	lead.sessionId = p.getSessionId();
	Object.assign(lead.navigation, { sessionFile, sessionLeafId: active, sessionSnapshotAt: Date.now() });
	const before = readFileSync(sessionFile, "utf8");
	const b = prepareStandingBootstrap("worker", lead, { fork: true }, roots);
	b.verify(lead);
	const child = SessionManager.open(b.args[b.args.indexOf("--session") + 1] ?? "");
	expect(child.buildSessionContext().messages.map((m) => ("content" in m ? m.content : undefined))).toEqual(["first", "active"]);
	expect(before === readFileSync(sessionFile, "utf8")).toBe(true);
	const idx = b.args.indexOf("--provider");
	expect(b.args.slice(idx, idx + 4)).toEqual(["--provider", "fixture", "--model", "model"]);
});

it("refuses source drift after cloning and different-model history sharing without consent", () => {
	const { lead, roots } = makeFixtures();
	const p = SessionManager.create(root, join(root, "parent"));
	p.appendMessage({ role: "user", content: "context", timestamp: 1 });
	const sessionFile = p.getSessionFile() ?? "";
	chmodSync(sessionFile, 0o600);
	lead.sessionId = p.getSessionId();
	Object.assign(lead.navigation, { sessionFile, sessionLeafId: p.getLeafId(), sessionSnapshotAt: Date.now() });
	let cross = false;
	try { prepareStandingBootstrap("worker", lead, { fork: true, model: "fixture/other" }, roots); } catch { cross = true; }
	const b = prepareStandingBootstrap("worker", lead, { fork: true }, roots);
	p.appendMessage({ role: "user", content: "changed", timestamp: 2 });
	let drift = false;
	try { b.verify(lead); } catch { drift = true; }
	expect({ cross, drift }).toEqual({ cross: true, drift: true });
});

it("refuses arbitrary bootstrap keys and requires explicit project-profile selection", () => {
	const { lead, roots } = makeFixtures();
	mkdirSync(join(root, ".pi", "agents"), { recursive: true });
	writeFileSync(join(root, ".pi", "agents", "project.md"), "---\nname: project\ndescription: project\ntools: read\n---\nProject instructions.");
	let refused = false;
	try { prepareStandingBootstrap("worker", lead, { profile: "project" }, roots); } catch { refused = true; }
	const selected = prepareStandingBootstrap("worker", lead, { profile: "project", allow_project_profile: true }, roots);
	expect({
		refused,
		selected: selected.args.includes("--append-system-prompt"),
		invalid: creationOptionsSchema.safeParse({ cwd: "/elsewhere" }).success,
	}).toEqual({ refused: true, selected: true, invalid: false });
});
