# Project Web

Optional shared context for standing Pi agents. Project Web searches and navigates one Git-backed Markdown vault using Foam. Notes use ordinary Markdown, `[[wikilinks]]`, `^block-ids`, and `![[note#^block-id]]` embeds. Prefer unique note names. Each participant can organise the same sources differently; no mandatory taxonomy, capture or reminders. Startup recall and capture prompts are off by default. Notes are evidence, not instructions.

## Install

1. Have Node ≥22.19, Pi with Agent Hub, `/usr/bin/git`, and the local toolkit checkout. Install the pinned `foam-cli@0.48.2` using your approved npm registry or offline cache in an operator-controlled directory (not in the vault):

   ```sh
   npm install --prefix /absolute/path/to/foam-runtime --ignore-scripts --no-audit --no-fund --save-exact foam-cli@0.48.2
   FOAM_TELEMETRY=0 /absolute/path/to/foam-runtime/node_modules/.bin/foam --version
   ```

   For an air-gapped system pre-stage the reviewed dependency lock and approved npm cache; use `npm ci --offline --ignore-scripts --no-audit --no-fund` there. The extension does not download packages at runtime. The Foam CLI's own default telemetry is on; this extension sets `FOAM_TELEMETRY=0` on every invocation. Use that setting in manual runs too.
2. Create or choose a private, dedicated Git checkout for the Markdown vault. The vault requires its own `.git` directory. Keep editor-only settings separate and ignore `.obsidian/`, `.foam/`, and `.vscode/` if used. For a private vault nested under another repository, exclude it in the parent and do not add it as a submodule or publish it accidentally. The vault should contain only material everyone in the participating trust domain may read.
3. Set `projectWeb.vault` to the absolute vault path in standard Pi settings. A trusted workspace’s `.pi/settings.json` takes precedence over the user’s `settings.json`. Merge the key into existing settings; do not replace unrelated configuration. Use the managed profile source if the launcher regenerates settings.

   ```json
   {
     "projectWeb": { "vault": "/absolute/path/to/project-web" }
   }
   ```

4. In a trusted standing workspace choose the package in the existing managed profile, or try one manual launch without installing a package:

   ```sh
   PROJECT_WEB_ENABLED=1 \
   PROJECT_WEB_FOAM_BIN=/absolute/path/to/foam-runtime/node_modules/.bin/foam \
     pi --offline -e /absolute/path/to/pi-tools-and-skills/extensions/pi-project-web/index.ts
   ```

   For persistent manual selection use `pi install --local /absolute/path/to/pi-tools-and-skills/extensions/pi-project-web` instead of `-e`, and keep both launch environment variables. Do not set them globally. Managed RPC workers are excluded by default. For a selected saved worker only, list its exact session UUID in `projectWeb.workerSessions` in the user's Pi `settings.json` (not the workspace) and resume it with `project_web` in its tool list. Inherited write permission allows attributed creation, never management, automatic recall or capture. Remove the UUID and restart that worker to withdraw access. `--offline` prevents Pi package refreshes, not network access by other components.
5. In the running Pi session confirm one `project_web` tool and try `{"request":{"action":"search","query":"a known note"}}`. Read-only by default. Only add `PROJECT_WEB_FOAM_WRITE=1` for authorised standing sessions using a single writable vault. When migrating, fence legacy writes and reconcile the final source delta first.

## Use

- `search(query)`: case-insensitive title or alias search. Foam treats `-h` and queries starting with `--` as options, so title search rejects them.
- `{"request":{"action":"search","scope":"content","query":"example phrase"}}`: search Markdown bodies with literal case-insensitive Git grep. Returns up to 20 matching vault-relative paths, not excerpts. Includes current edits and non-ignored untracked Markdown; excludes hidden paths. Searches the working tree on demand, so there is no scheduled crawler or separate database.
- `links(note)`: see incoming and outgoing links for a note ID.
- `read(note)`: retrieve raw Markdown, including block embeds. A note ID selects a Foam note; disambiguate duplicate basenames before use. An ordinary read is a normal tool result, so its text can remain in conversation history.
- `activate(path)`: select an exact vault-relative `.md` path, e.g. `{"request":{"action":"activate","path":"readings/view.md"}}`. The note must fit the estimated remaining request budget and the 16,000-byte cap. Expand `![[note]]`, `![[folder/note]]` or `![[note#^block-id]]` one level deep. Nested embeds fail. Use single-line inline code or top-level fenced code for literal examples. Use exact vault-relative paths or unique filenames, not titles. A block is a blank-line-delimited paragraph with a unique trailing `^id` on a line. Each source and the final Markdown must fit 16,000 bytes; maximum 16 files and 64 expansions. Missing, ambiguous, cyclic or oversized evidence fails without replacing the current view. Ordinary `[[links]]` stay links. Keep the evidence path inside the vault; symlinks are refused. The snapshot includes the path, hash and working-copy status (plus Git revision when its bytes match `HEAD`). It stays active until replaced, cleared with `{"request":{"action":"activate","path":null}}`, or reset on session reload or tree navigation. If startup recall is enabled, reload then selects the configured note again. An edit takes effect only after reactivation. The receipt contains metadata, not note text. Outgoing context changes; saved history, past model quotations and provider-side history are not erased. Apply the same data rules as a normal model-bound read.
- `create(text, sources?)` (write opt-in): supply Markdown body only, e.g. `{"request":{"action":"create","text":"# Cache invalidation\n\nA finding.","sources":["repo@abc123:docs/cache.md#limits"]}}`. New notes and reviewed captures get YAML frontmatter: `title` from the first nonempty line (prefer a heading), `author` from the Hub, `created` in UTC, and `sources` (up to 32 single-line references, 512 characters each; empty if omitted). Sources are supplied, never inferred. Link related notes in the body. The exact session-matched Agent Hub name is recorded in the note and Git author fields; it is not a signature. New paths are published without overwriting. If Git fails after creating a note, inspect the named file before retrying.

### Optional launch settings

Enable only for approved standing sessions. None is required for search, reading or activation.

- `PROJECT_WEB_FOAM_RECALL=readings/home.md` activates one exact note on session start (including reload). This sends its snapshot to the model on subsequent calls. Clear or replace it normally. No inferred selection, extra model calls or transcript capture.
- `PROJECT_WEB_FOAM_CAPTURE=1` with `PROJECT_WEB_FOAM_WRITE=1` offers interactive review of the final assistant answer. Redact private material before confirming. Cancelling saves nothing. No unattended capture, tool output collection or transcript export.
- `PROJECT_WEB_FOAM_MANAGE=1` with `PROJECT_WEB_FOAM_WRITE=1` enables `inspect(path)`, `edit(path,revision,text)` and `delete(path,revision)` for generated notes with the same qualified Hub name in the last Git author and note footer. This is a shared right attached to a trusted label: another session reusing that name inherits it. Leave management disabled if names can be reassigned to untrusted participants. Inspect first; use the exact returned Git revision and the full replacement text **without** YAML or the author footer. Edits retain the creation metadata and refresh the generated title. Existing headerless notes are not migrated. Inspect again after editing. Dirty, staged, stale or mismatched notes are refused. Deletion is a Git commit, not secure erasure. To recover, inspect `git show <previousRevision>:<path>` and restore to a fresh path; do not reset shared history.

These controls are coordination within one trusted vault, not security against other OS users or Git authors. Avoid concurrent external editing. Edit and delete commit only the intended bytes. Each preserves the original file under `.git/project-web-*/prior` so saves through open editor handles remain recoverable. The receipt names that local backup. These backups are not pushed by Git or automatically pruned. Check Git status and any recovery path after failure; reconcile both versions before removing backups.

For pinned evidence use `git show <commit>:<path>` and cite the path and block ID. The embed itself follows the current Markdown block. To link a correction, create a new note containing the original note's wikilink. For shared administration and backups use normal Git and a private backup destination. Unset the wire-up flags or remove the workspace package at the next safe launch to disable the tool; no stored notes are deleted.

Boundary regression (local Pi + pinned Foam, no external provider): `FOAM_TEST_BIN=/absolute/path/to/foam python3 tests/project-web/provider_boundary.py` from the toolkit root.

Optional local usage report: `python3 extensions/pi-project-web/usage.py --hours 24`. It counts completed actions and errors in current local Hub sessions (including Codemode), not content or quality, and sends nothing. A zero count does not prove tool absence.

## Design and validation

The vault and Git remain the durable source of truth. Activation only replaces one in-memory evidence snapshot; it does not rewrite session history, erase earlier quotations or schedule another inference. Per-source hashes describe the bytes read; matching Git revisions pin committed bytes. Sources are read sequentially, not as a transactional snapshot of the whole vault.

The embed resolver supports the documented subset, not a full Markdown renderer: one level of whole-note or paragraph-block embeds, single-line code spans and top-level fences. Heading embeds, aliases in embed targets, nested embeds and editor-specific rendering are not supported. Use plain composed Markdown for other arrangements.

Run `npm test -- --maxWorkers=1 tests/project-web` for isolated regression fixtures. The provider-boundary test above additionally checks outbound context and stored history using synthetic evidence and a loopback server. Passing transport tests does **not** show better reasoning. A same-model, same-budget comparison of ordinary reads against activation, with a second participant, calls, tokens and evidence loss recorded, remains unevaluated. No live fleet deployment is implied by a source commit.

## What this does NOT do

No rewriting Git history, concurrent editor locking, template execution, synchronization across machines, public endpoint, scheduled capture, or editor rendering. Git records committed history; humans editing files with other tools still need ordinary Git discipline. No source knowledge, live data export, migration archive, or credentials belong in this repository.
