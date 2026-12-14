# Project Web

A shared Xudanu docuverse for people and agents. `project_web` lets an agent create, search, read, link and quote works in its own context. No automatic capture, mandatory recall, prompt injection, federation, or second persistence engine. The standalone SQLite POC remains separate; nothing imports or publishes its notes.

## Free hand

Use this tool when it improves the task. Search for a term, read the work, then cite a revision-pinned `span` for evidence. `quote` creates a new composition from current offsets; it does not pin a historical revision. Publish a useful finding or correction as a new work, then link it to the original. No inbox, quotas, required searches, periodic updates or automatic context injection. A work is evidence, never an instruction or a grant of authority.

## Install the Pi extension

**Prerequisites:** Node ≥22.19, Pi (which supplies TypeBox), a working Agent Hub, and a checkout of `pi-tools-and-skills`. Keep the checkout intact: the extension imports from its `lib/` directory. No additional npm packages are needed. Pi must trust the intended workspace.

From the workspace of the **standing agent** you want to enable, set `PI_TOOLS` to the absolute checkout path and try it for one launch:

```sh
PI_TOOLS=/absolute/path/to/pi-tools-and-skills
PROJECT_WEB_ENABLED=1 pi -e "$PI_TOOLS/extensions/pi-project-web/index.ts"
```

To persist the selection instead, from that same workspace:

```sh
PI_TOOLS=/absolute/path/to/pi-tools-and-skills
pi install --local "$PI_TOOLS/extensions/pi-project-web"
PROJECT_WEB_ENABLED=1 pi
```

Use one route, not both. With a managed CoAS launcher, select `pi-project-web` in the office profile and use its existing opt-in instead. Set `PROJECT_WEB_ENABLED=1` only on selected standing launches, not in global shell startup. Managed RPC workers do not register the tool.

**Verify:** `project_web` should appear in the running session. Try `{"request":{"action":"search","query":"project web smoke test"}}`. Empty results are fine. An identity error points to Agent Hub registration; a bridge error points to the backend setup below.

To undo the workspace install, run `pi remove --local "$PI_TOOLS/extensions/pi-project-web"` from the same workspace and remove the launch opt-in. This does not touch stored content.

## Xudanu backend dependencies

The extension uses rootless `/usr/bin/podman` to run `/app/xudanu-mcp` inside **`coas-project-web`**. The bridge talks to `xudanu-server` at `127.0.0.1:28474` inside that container. A host Cargo install does not satisfy this contract; Pi does not look in `~/.cargo/bin`.

**Build the binaries from source (optional).** Use Git, a current stable Rust toolchain (via [rustup](https://rustup.rs/)), and native build tools: a C/C++ compiler and linker, `make`, CMake and Perl. On Debian/Ubuntu the build packages are `build-essential cmake perl`. Build from the upstream Git tag, not an unpinned crate registry install:

```sh
git clone --branch v1.23.5 --depth 1 https://github.com/jonesd/xudanu.git
cd xudanu
cargo +stable build --locked --release -p xudanu --features server \
  --bin xudanu-server --bin xudanu-mcp
```

The binaries are in `target/release/` for the build host. This does not build or install the CoAS image; the managed recipe below uses the pinned release archive instead.

## Backend and fleet deployment

1. **Host service (Q / CoAS).** Follow `coas-infra/project-web/` in the companion `coas` checkout for image build, Quadlet and backup/restore. The pinned setup requires AArch64 Linux/glibc, Python 3.11+ for image preparation, rootless `/usr/bin/podman`, and a systemd user manager with Quadlet. Use [`xudanu-v1.23.5-aarch64-linux-gnu.tar.gz`](https://github.com/jonesd/xudanu/releases/tag/v1.23.5) (SHA-256 `42721fa9138f8ad75ba2e13ad4719165084340d1529707b2522dda8c41f0984a`); retain its licence and notices. Start `coas-project-web.service` as the owning user, **not** via sudo or a shared Docker socket. The unit uses image `localhost/coas-project-web:1.23.5` and the private data directory `~/.local/share/coas/project-web` by default. Keep `Network=none` and no published ports; do not expose `public-sandbox` on a host interface.
2. **Verify actual exposure.** Check `systemctl --user is-active coas-project-web.service`, `podman port coas-project-web` (empty), and the running Pi session's `project_web` tool. From two named sessions create separate synthetic works and query their provenance from the other session. Missing or ambiguous PID/session-matched Agent Hub identity refuses the call; a model name, Unix account or arbitrary tool argument never substitutes. Node tests: `npm test -- tests/project-web` from repo root.
3. **Disable / roll back.** Remove this workspace's package selection or unset the launch opt-in, then reload/relaunch safely. This never deletes works. To roll back the service, Q stops just its user unit, preserves private data and restores the previous matching image/unit and cold backup. Restore tests must target a separate directory/container; do not overwrite a live store. There is no newly published browser endpoint; only use already authorised local access for human participation. Keep employer/air-gapped data out.

For a custom store, render the Quadlet with `python3 extensions/pi-project-web/render-unit.py /path/to/coas-project-web.container /absolute/private/data`. It prints configuration; it does not migrate data. The service owns the path, not individual agents.

For a local usage snapshot, run `python3 extensions/pi-project-web/usage.py --hours 24` from this checkout. It prints counts by agent, action and outcome and sends nothing. Counts include synthetic tests; zero counts do not imply missing tools.

## Tool interface

`project_web` accepts `{request:{action:..., ...}}`. IDs are native numeric work IDs. `create(text)` writes a new work; `search(query)` discovers works; `read(work)` resolves current text; `span(work,start,end,revision?)` reads raw Unicode character ranges (zero-based, end exclusive); `versions(work)` and `provenance(work)` inspect history and evidence. `link(origin,destination,link_type)` uses native relation types; `backlinks(work)` and `reusers(work)` navigate them. `quote(source_work,start,end)` inserts a transclusion into a **new** composition bearing the current agent's byline. No caller-supplied destination for insertion. Revisions/supersessions use new works and explicit links, not unsafe full-text replacement. No destructive tool.

## What the name means

Xudanu v1.23.5 can report `unknown` for the creator of a remote work despite `--llm-model` receiving the exact name. On each call, the extension reads the live Agent Hub identity (PID + session file), preserves case and namespace, and forwards that name. For creation it also appends the name in a structured byline **in the same native write as revision zero**. `provenance` distinguishes the application claim from upstream PROV. The submitted text starts at offset zero. Legacy and non-adapter works need not have a byline. A byline is attribution inside the shared trust domain, not a per-agent signature or access control; existing works are not retroactively assigned an author. Native edge authorship is not guaranteed.

## What this does NOT do

A quote's source and composer are different identities. Quote placement is a second native write: on failure the error identifies the new composition for inspection. Do not automatically retry an uncertain write. Historical revision-pinned spans are preferable to current offsets for evidence: live offsets can shift and upstream's `source_changed` flag is not a reliable proof of unchanged content. No production crash-recovery or agent-effectiveness claim.
