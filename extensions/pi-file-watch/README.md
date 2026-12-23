# Pi File Watch Extension

Small configurable watcher for explicitly listed files.

## Using it from an agent

Call `file_watch_list {}` to inspect the active paths. After an authorized config edit, call `file_watch_reload {}`; it restarts the watches and clears pending batches. A `firewatch_batch` names changes, not instructions or file contents. Read a named file only if the task calls for it.

**Maintainers:** [index.ts](index.ts) registers the tools; [watcher.ts](watcher.ts) batches events and [file-metadata.ts](file-metadata.ts) bounds reads. From the repo root, run `npm test -- tests/pi-file-watch`.

## What it does

- Watches explicitly configured file paths with `node:fs.watch` and `recursive: false`.
- Watched directories are watched non-recursively: created, changed, or deleted
  children are reported as per-file entries in the same `firewatch_batch`;
  children are discovered from events only and never listed or scanned.
- Debounces file-system events, then batches notifications to reduce autosave noise.
  Retargeting a watched file symlink reconnects that watch without clearing other pending events.
- Emits metadata-only hidden `firewatch_batch` messages; it does not open overlays or inject file contents.
- Allows symlink or external workspace targets by config.
- Provides `/file-watch` (settings overlay in interactive sessions), `file_watch_list`, and `file_watch_reload`.

## Interactive settings

In an interactive session `/file-watch` opens a settings overlay built on Pi's
`SettingsList`:

- **Watched files** — enter opens the list editor: `↑/↓` select, `d` delete,
  `a` add a path (file or directory) with native text input (cursor editing,
  bracketed paste), `esc` back. Duplicate paths and lists beyond 32 entries
  are rejected.
- **Trigger agent turn / Allow external paths / Follow symlinks** — on/off
  toggles.
- **Hash byte limit / Debounce / Batch window** — value cycles (1k…64k,
  250ms…5s, off/30s/2m/5m/10m).

Every change is persisted immediately to `.pi/file-watch.json` (unknown keys
preserved, atomic write) and the watchers reload on the spot; the status line
refreshes with the new state. Rapid edits are serialized so concurrent saves
cannot clobber each other. Non-interactive sessions keep the previous
behavior: `/file-watch` reloads and refreshes the status line.

## What this does NOT do

- No recursive discovery or scans.
- No automatic path creation.
- No shell execution.
- No file-body injection; agents should use read tools when content is needed.
- No file writes except the explicit `/file-watch` overlay edits described above;
  the watchers themselves never write files or state.
- No overlay in non-interactive sessions; `/file-watch` there only reloads and
  refreshes the status line, and details stay in `file_watch_list`.

## Configuration

Create `.pi/file-watch.json`:

```json
{
  "watch": [".pi/journal.md"],
  "debounceMs": 500,
  "batchWindowMs": 120000,
  "triggerTurn": false,
  "allowExternalPaths": false,
  "followSymlinks": false
}
```

`batchWindowMs` defaults to `120000` (two minutes). During that window, repeated changes to the same file are coalesced into one final-state change with `change_count`.

Directory entries watch the directory itself. Child events follow the same
debounce/batch pipeline and safety rules: regular children get hash, size, and
mtime; symlinked children, nested directories, and deleted files emit
path/event metadata only; names like `..` or paths with separators are
ignored. The watch is on the directory inode — if the directory itself is
replaced, the watcher goes stale until `file_watch_reload`.

`followSymlinks: false` rejects symlinks in the file path, including parent
directories. `allowExternalPaths: false` checks the resolved target against the
workspace even when symlink following is enabled. Cached paths are revalidated
before hashing; a changed target is not read until rediscovery. Use
`file_watch_reload` after replacing a parent-directory link.

`maxBytes` bounds hashing (default `12000`, configurable from `512` to `128000`).
Larger files still emit size and modification time, but omit `hash`; file content
is never injected. Reads are capped at the limit plus one growth-detection byte,
using a no-follow regular-file descriptor. Files that change during hashing,
become unreadable, or disappear omit the hash. Hashing stays synchronous but
bounded; there is no background read to survive reload. Reload/shutdown cancels
pending debounce and batch timers.

Emitted `firewatch_batch` details include `window_start`, `window_end`, and `changes`. Each change may include `path`, `event`, `hash`, `byte_size`, `mtime`, `target`, and `change_count`.

Pending debounce/batch state retains at most 256 distinct paths in aggregate.
Further unique-path events are omitted until capacity is available; batches report
`overflow_events` (omitted event count, not a unique-file count) in details and
notification text. Existing retained paths still coalesce normally. Reload clears
pending paths and overflow counts. No directory scan or cadence change is involved.
