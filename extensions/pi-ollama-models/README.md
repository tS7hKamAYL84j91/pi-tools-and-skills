# Pi Ollama Models Extension

Registers an `ollama` provider. Pi discovers models from the Ollama CLI during native catalog refresh (including `/model`) when model networking is enabled. Discovery updates the live catalog only: startup, reload, and picker refresh do not write `models.json`. If the CLI is missing or the service is stopped, refresh keeps the last good live list for that session.

**Maintainers:** [index.ts](index.ts) owns discovery, provider registration, and explicit export. From the repo root, run `npm test -- tests/pi-ollama-models tests/shared/extension-registration.test.ts`.

## Install

```bash
make setup-package PACKAGE=pi-ollama-models
```

Start Ollama separately, then use Pi’s `/model` picker. The default endpoint is `http://localhost:11434/v1`, using `openai-completions` and a placeholder API key. If you use another Ollama server, set `OLLAMA_HOST` for the CLI and the corresponding `providers.ollama.baseUrl` (with `/v1`) in Pi’s `models.json`. The CLI and Pi use their own endpoint settings.

## Model settings

Discovery reads the model context length and infers reasoning, vision, and Qwen compatibility from `ollama show` and the model ID. It falls back to an 8192-token context window and uses a 4096-token output limit by default.

Pi applies your provider settings and `providers.ollama.modelOverrides` on top of discovered models. For example:

```json
{
  "providers": {
    "ollama": {
      "modelOverrides": {
        "qwen3:8b": { "contextWindow": 16384 }
      }
    }
  }
}
```

Existing `providers.ollama.models` entries are left untouched. Pi treats them as static definitions, so they can mask live metadata and keep uninstalled models visible. To switch an old generated list to live discovery, move intentional per-model metadata into `modelOverrides`, then remove the generated entries from `models`. Keep any static definitions you still want (for example, for offline selection). The extension cannot tell which fields in the old list were hand-edited and does not migrate them automatically.

## Explicit sync tool

- `pi_ollama_sync_models {"dryRun":true}` reports the inventory without writing.
- `pi_ollama_sync_models {}` writes a static snapshot to `models.json` in Pi’s agent directory (including `PI_CODING_AGENT_DIR`). It preserves other providers, Ollama provider settings, `modelOverrides`, and existing model fields for discovered IDs. It removes static Ollama entries for IDs absent from the discovered inventory. Use this only when you want a static snapshot; ordinary refresh does not need it.
- `PI_OLLAMA_MODELS_PATH` is a trusted operator override for the explicit tool’s output path only. It does not change where Pi reads its model settings.
- Deprecated `modelsPath` and `ollamaCommand` tool inputs remain accepted and ignored. Tool callers cannot redirect the write or select an executable.

## What this does NOT do

`PI_OLLAMA_COMMAND` must be an absolute executable path whose basename is `ollama`. Otherwise discovery tries only `/opt/homebrew/bin/ollama`, `/usr/local/bin/ollama`, `/usr/bin/ollama`, and `~/.local/bin/ollama`. It never resolves commands through PATH or the workspace. The extension does not install, start, or configure Ollama.

Explicit writes use an advisory lock shared by cooperating writers and atomic replacement with mode `0o600`. Manual editors do not share the lock. If JSON parsing fails, the tool leaves the file alone.
