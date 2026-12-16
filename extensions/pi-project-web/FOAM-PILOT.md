# Project Web Foam migration pilot

This is a cutover candidate, not the live extension or a claim of complete migration. The normal `index.ts` selects Foam only when `PROJECT_WEB_ENABLED=1` and `PROJECT_WEB_FOAM_BIN` are both set in a standing lead. Removing only `PROJECT_WEB_FOAM_BIN` reselects Xudanu on the next launch; do not use both backends for active writes. For a disposable check, load **only** `foam.ts`. The candidate uses upstream `foam-cli@0.48.2`, not Foam's private SDK: `search`, `note show --links`, `note show --content`. CLI telemetry is disabled on every child launch (`FOAM_TELEMETRY=0`). For standalone CLI checks, set the same variable. Do not use `npx` from the wrapper or point this pilot at work data until dependency and vault permissions are approved.

Set `projectWeb.vault` in standard Pi settings (trusted project `.pi/settings.json` overrides user `settings.json`). Use an absolute path to a private, dedicated Git vault:

```json
{"projectWeb":{"vault":"/path/to/project-web"}}
```

```sh
PROJECT_WEB_FOAM_BIN=/path/to/node_modules/.bin/foam \
  pi --offline -e /path/to/pi-tools-and-skills/extensions/pi-project-web/foam.ts
```

`project_web` requests are `{request:{action:"search",query:"term"}}`, `{request:{action:"links",note:"note-id"}}`, and `{request:{action:"read",note:"note-id"}}`. With explicit `PROJECT_WEB_FOAM_WRITE=1` the tool can `create(text)` only: it publishes a fresh path without overwriting, using the exact Agent Hub identity, and commits just that path. If Git fails after creation, the file remains for inspection. No replace, rename, template evaluation, automatic recall or capture. Do not load `foam.ts` separately alongside `index.ts`, which registers the same tool name. No new graph storage is used. Git history stays in the vault. Foam's graph resolves links; the wrapper does not parse or render embeds.

Rehearsed on the three synthetic works only: named links, backlinks and a raw Obsidian-style block embed through a real Pi RPC process, and original/current passage via Git. Obsidian UI rendering is unverified. The preliminary migration found that historical raw text and resolved live text can differ without a byte of source text changing. A production exporter must preserve structural editions and native evidence as well as bytes, enumerate the source accurately, and report exceptions rather than flatten silently. Keep all private data out of code repos.
