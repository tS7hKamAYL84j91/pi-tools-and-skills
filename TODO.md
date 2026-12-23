# Current work

- [ ] Identify the paused Goal and confirm whether it still needs to resume.

## Voice and MatrixRTC audit

Original Ponytail findings, in their original numbering. Checked means the named fix is present and the stated evidence exists; it does not mean deployment or release approval. QC26 was the bounded remediation review; QC27–QC32 covered the disposable lab harness.

- [x] **1. Validate `--voice-dir` bundle trust.** `lib/voice-local.ts` now checks the bundle in `localSpeech()`. The offline fixture rejects a writable engine before opening audio.
- [ ] **2. Verify the full CI gates.** Knip now includes the `.mjs` tests, Semgrep includes `voice-app/`, and the reviewed import and FIFO call sites were addressed. Full Knip, Semgrep and TypeScript checks were not independently verified in this checkout.
- [x] **3. Restore explicit stop → unload → re-arm.** The owner permits a new consent prompt after ordinary cleanup; terminal revocation still prevents re-arm. Verified with offline owner fixtures, not live custody.
- [x] **4. Include the offline Node and stdlib Python suites in CI.** The CI workflow and `make test` invoke both runners. QC26 ran the scoped Node and Python suites offline.
- [x] **5. Refresh the voice handoff checksum manifest.** `sha256sum -c --quiet docs/voice-matrix.sha256` passed on the current checkout. Recheck when sealing another handoff.
- [x] **6. Add voice registration and namespace coverage.** The registration fixture covers `pi-voice`; the namespace check scans `voice-app/` and passed. The new Vitest registration case was not independently run here.
- [ ] **7. Retire superseded voice paths.** Deferred. Inventory callers and retain a verified rollback path before removing a launcher or protocol.
- [ ] **8. Decide subpackage module format.** Deferred. Verify the package loaders before adding `"type": "module"` to the voice and Matrix manifests.
- [x] **9. Remove the false 30-second Pipecat idle cutoff.** The pipeline's idle timeout is disabled; owner lifetime and revocation remain in force. Offline regression passed.
- [x] **10. Keep the call alive after an overlong utterance.** The detector discards the whole over-cap phrase instead of clipping it or ending the call. Offline tests cover the boundary and the next utterance.
- [ ] **11. Finish independent verification of the Matrix SDK logger fix.** The patch rebuilds existing named Matrix loggers without wrapping the global factory, and a regression fixture exists. The lead reported a green probe; my separate probe did not yield a valid end-to-end pass.
- [ ] **12. Reduce Vosk latency.** The quiet-input gate is implemented and tested. A warmed call-scoped worker was deferred; measure latency before adding one.
- [x] **13. Explain the clean environment before the `--pi-local` prompt.** Offline test checks for the environment guidance and no `LISTEN` prompt on rejection.
- [ ] **14. Consolidate bounded newline framing.** Deferred. Preserve byte limits, stream behavior and failure handling before sharing a helper.

### Lab follow-up (separate from the original findings)

- [x] Verify receiver and teardown checks offline. QC31 checked failure cleanup by source and fail-closed startup; QC32 passed synthetic contiguous-PCM and silence tests. Neither ran the lab.
- [ ] Verify repeatable authenticated reply decoding and clean exit in the isolated lab. The lead reported a reviewed pass and clean exit on decode failure; authenticated decoding remains open. No production activation is implied.
