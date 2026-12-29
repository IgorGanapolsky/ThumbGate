---
review: adversarial
reviewer: egm-design
doc: docs/designs/2026-12-29-staged-scan-size-cap.md
doc_sha256: 853fb9016713fc4f6e0856f86b7af71031ca1c8646f5e1f2b497595ec130503e
reviewer_run: d32b1a51-fba7-4fcc-8b66-358c6590dc9c
verdict: GO
blockers: 0
---

# Adversarial Critic Review (`egm-design`)

## Blocker

None.

## Major (Recorded in `## Accepted trade-offs` in the final doc)

1. **Unvalidated `NaN` / negative `cap`:** `runCappedGit(Number(process.argv[3]), ...)` lacks finiteness/non-negativity validation; accepted because `scanDiffArgs` passes finite positive byte limits (`MAX_STREAM_BYTES = 256 MiB` or positive test caps), with bounds validation deferred to follow-up hardening.
2. **Child `error` (`ENOENT`/`EACCES`/`EMFILE`) parity when `isRepo === false`:** `runCappedGit` prints to stderr and exits `1` (`res.error` stays undefined), so `isRepo === false` suppresses exit `1`; accepted because staged commit checks inside repos have `isRepo !== false`.
3. **`SIGTERM` handler collides with `child` `'close'` signal forwarding:** If `git` externally receives `SIGTERM`, re-raising triggers `process.on('SIGTERM', () => stop(1))` and exits `1`; accepted while parent timeout is the only expected `SIGTERM` source.
4. **Windows fallback, `EAGAIN` on pipes, `EIO` stderr matching, and `spawn === spawnSync` coupling:** Documented in Non-Goals and `## Accepted trade-offs` (`fd` is a regular unlinked temp file opened by `scanDiffArgs`, not a non-blocking pipe).

## Nit

1. Full module/regex initialization runs on `--capped-git` helper startup; splitting or early dispatch can trim cold start in a follow-up.
2. Stripping `NODE_DEBUG`/`NODE_DEBUG_NATIVE` and using synchronous `fs.writeSync(2, ...)` before `process.exit` can harden stderr flushing in a follow-up.

Verdict: GO
