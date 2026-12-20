#!/usr/bin/env bash
set -euo pipefail

fail() { printf '%s\n' "$1" >&2; exit 64; }
[[ $# == 3 ]] || fail 'usage: run-gravitas-voice-only.sh /approved/workspace /voice/agent-dir /owner/binding.ts'
for path; do [[ $path == /* ]] || fail 'All paths must be absolute'; done
workspace=$(realpath -e -- "$1") && [[ -d $workspace ]] || fail 'Workspace not found'
voice_agent=$(realpath -e -- "$2") && [[ -d $voice_agent ]] || fail 'Voice agent-dir not found'
binding=$(realpath -e -- "$3") && [[ -f $binding ]] || fail 'Owner binding not found'
if [[ $workspace == / || $voice_agent == / || $workspace == "$voice_agent" ||
      $workspace == "$voice_agent/"* || $voice_agent == "$workspace/"* ]]; then
	fail 'Workspace and voice agent-dir must be separate'
fi
active=$(realpath -e -- "${PI_CODING_AGENT_DIR:-${HOME:-}/.pi/agent}" 2>/dev/null) || active=''
[[ $voice_agent != "$active" ]] || fail 'Cannot reuse the active agent-dir'

cd -- "$workspace"
# Use only an explicitly trusted owner binding. No workspace approval or credential transfer here.
exec pi --agent-dir "$voice_agent" --no-session --no-extensions --no-mcp --no-skills \
	--no-prompt-templates --no-themes --no-context-files --no-tools --offline \
	--provider openai-codex --model gpt-6.3-astra -e "$binding"
