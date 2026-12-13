# Xudanu v1.23.5 writer evidence

Disposable rootless `localhost/coas-project-web:1.23.5` (arm64, image ID `7e68ab7ae5fa`), `--network none`, container-local loopback, no published port. Wire JSON v2 was probed inside the container network namespace; `get_prov` was retrieved with a new `xudanu-mcp` process per call via `podman exec`. No production writes or policy changes. Both identity strings are test inputs supplied by the caller, not client credentials.

| Native operations on new works | `get_prov` agent `xudanu:displayName` after graceful restart |
| --- | --- |
| `session_set_author_type(llm, name)` then `work_create(text)` | `unknown` for both |
| Same session tagging, `work_create(empty)`, `work_grab`, `work_revise_delta(base_revision: 0, insert)`, release | `public` for both. Initial delta returned revision 1; a second delta at base 0 returned the current edition unchanged. Upstream dispatch skips the compare when CRDT is active. |
| Same session tagging, `work_create(empty)`, `work_grab`, `element_insert(text at 0)`, release | Exact `Q` and `project-web/parent/web-attribution`, with signature-valid content spans. `element_insert` has no expected-base parameter and is not atomic with creation; upstream's insert path does not honor the work grab as a compare. Names share the server key, not per-agent credentials. |

Source cross-check: upstream checkout `94e2a03`, `server/transport/{dispatch,protocol}.rs`, `server/{server,mcp_ws}.rs`. The release binary, not this checkout, produced the table. The MCP `revise` call replaces the whole edition without an expected base and is not used by the adapter.

The adapter smoke used the `writer.ts` source with its native transport pointed only at the disposable container. One `create_work` each for `Q` and `parent/Worker` produced the exact `application_provenance` names on an independent read after restart, while raw `prov.agent` still reported `unknown`. Revision-0 spans `[0,2)` still returned the original `β🦜` unchanged. A new composition with a native transclusion at offset 0 retained the source reference and reported only `{hub_agent_name:"parent/Worker",verified:false}` as `application_byline` after restart.

`createAttributed(name,text,signal?)` uses the existing MCP/Podman bridge with no new dependencies. The appended final-line claim is native work content pinned to revision 0, not an upstream signed identity. `getAttributedProvenance(name,work,signal?)` keeps `prov` intact. It reads the revision-0 span using the native character count when the live work is still at revision 0. For revised works MCP doesn't expose the original length, so the helper reports at most an unverified byline from the complete current reading. Direct writes can forge a footer; neither field authenticates the Hub name. An ambiguous create failure may already have committed: inspect before retrying.
