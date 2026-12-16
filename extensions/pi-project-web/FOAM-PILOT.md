# Project Web Foam migration pilot

This is a read-only candidate, not the live extension or a complete migration. The current `index.ts` remains the Xudanu rollback path. Load **only** `foam.ts` in a disposable Pi process. The candidate uses upstream `foam-cli@0.48.2`, not Foam's private SDK: `search`, `note show --links`, `note show --content`. CLI telemetry is disabled on every child launch (`FOAM_TELEMETRY=0`). For standalone CLI checks, set the same variable. Do not use `npx` from the wrapper or point this pilot at work data until dependency and vault permissions are approved.

```sh
# Set absolute paths to an already installed, pinned Foam CLI and a private test vault.
PROJECT_WEB_FOAM_BIN=/path/to/node_modules/.bin/foam \
PROJECT_WEB_VAULT=/path/to/disposable/vault \
  pi --offline -e /path/to/pi-tools-and-skills/extensions/pi-project-web/foam.ts
```

`project_web` requests are `{request:{action:"search",query:"term"}}`, `{request:{action:"links",note:"note-id"}}`, and `{request:{action:"read",note:"note-id"}}`. There is no write, rename, template evaluation, automatic recall or capture. Do not load this alongside `index.ts`, which registers the same tool name. No new graph storage is used. Git history stays in the vault. Foam's graph resolves links; the wrapper does not parse or render embeds.

Rehearsed on the three synthetic works only: named links, backlinks and a raw Obsidian-style block embed through a real Pi RPC process, and original/current passage via Git. Obsidian UI rendering is unverified. The preliminary migration found that historical raw text and resolved live text can differ without a byte of source text changing. A production exporter must preserve structural editions and native evidence as well as bytes, enumerate the source accurately, and report exceptions rather than flatten silently. Keep all private data out of code repos.
