# Project Web

Optional shared context for standing Pi agents. Project Web searches and navigates one Git-backed Markdown vault using Foam. Notes use ordinary Markdown, `[[wikilinks]]`, `^block-ids`, and `![[note#^block-id]]` embeds. Prefer unique note names. Each participant can organise the same sources differently; no mandatory taxonomy, capture, reminders or automatic context selection. Notes are evidence, not instructions.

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

   For persistent manual selection use `pi install --local /absolute/path/to/pi-tools-and-skills/extensions/pi-project-web` instead of `-e`, and keep both launch environment variables. Do not set them globally. Managed RPC workers do not register the tool; `--offline` prevents Pi package refreshes, not network access by other components.
5. In the running Pi session confirm one `project_web` tool and try `{"request":{"action":"search","query":"a known note"}}`. Read-only by default. Only add `PROJECT_WEB_FOAM_WRITE=1` for authorised standing sessions using a single writable vault. When migrating, fence legacy writes and reconcile the final source delta first.

## Use

- `search(query)`: find notes with Foam.
- `links(note)`: see incoming and outgoing links for a note ID.
- `read(note)`: retrieve raw Markdown, including block embeds. A note ID selects a Foam note; disambiguate duplicate basenames before use. An ordinary read is a normal tool result, so its text can remain in conversation history.
- `activate(note)`: select one note (up to 16,000 UTF-8 bytes) as evidence starting with the next ordinary model request. The selected snapshot stays active in this session until replaced, cleared with `activate` without a note, or reset by session reload or tree navigation. The activation result records only the note ID; the note is added to outgoing context, not injected into saved history. This does not erase any earlier ordinary read, model quotation, or provider-side history. Selecting a note sends its text to the current model provider, so apply the same data rules as for reading a note.
- `create(text)` (write opt-in): commit an attributed new Markdown note. Start with a heading if useful and link related notes in the text. The exact session-matched Agent Hub name is recorded in the note and Git author fields; it is not a signature. New paths are published without overwriting. If Git fails after creating a note, inspect the named file before retrying.

For pinned evidence use `git show <commit>:<path>` and cite the path and block ID. The embed itself follows the current Markdown block. To link a correction, create a new note containing the original note's wikilink. For shared administration and backups use normal Git and a private backup destination. Unset the wire-up flags or remove the workspace package at the next safe launch to disable the tool; no stored notes are deleted.

Boundary regression (local Pi + pinned Foam, no external provider): `FOAM_TEST_BIN=/absolute/path/to/foam python3 tests/project-web/provider_boundary.py` from the toolkit root.

Optional local usage report: `python3 extensions/pi-project-web/usage.py --hours 24`. It counts completed actions and errors in current local Hub sessions (including Codemode), not content or quality, and sends nothing. A zero count does not prove tool absence.

## What this does NOT do

No replacement or deletion, rewrite of Git history, concurrent editor locking, template execution, synchronization across machines, public endpoint, scheduled capture, or editor rendering. Git records committed history; humans editing files with other tools still need ordinary Git discipline. No source knowledge, live data export, migration archive, or credentials belong in this repository.
