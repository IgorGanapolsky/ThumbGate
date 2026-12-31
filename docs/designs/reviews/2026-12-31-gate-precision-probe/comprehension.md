---
review: comprehension
reviewer: egm-comprehension
doc: docs/designs/2026-12-31-gate-precision-probe.md
doc_sha256: 23302a5cc9d9583c36c8a4aaa1bbeb72822e1993245370dd7112a81aa441788d
reviewer_run: 73a613ac-5a98-45cf-b6a0-54efaefe9363
verdict: GO
blockers: 0
---

**What this proposes**
Add `scripts/gate-precision-probe.js` to run the 52-command corpus against `bin/cli.js gate-check` in a sanitized temp git sandbox via a worker pool. It scores precision/recall and integrates into `thumbgate doctor` via a sync wrapper (`--precision`, `--no-precision`, `--table`, `THUMBGATE_DOCTOR_NO_PRECISION=1`).

**How the existing system works, per this document**
ThumbGate checks commands via `bin/cli.js gate-check` (`security-baseline.js`, `gates-engine.js`) and ships the 52-command corpus (`config/gate-precision-probes.json`). Sync `thumbgate doctor` currently lacks an end-to-end hook self-test.

**Findings & Resolution**
1. **Major** (Plan §2): Undefined env flags (`THUMBGATE_TEST_FIXTURE`, `THUMBGATE_IN_PRECISION_PROBE`, `THUMBGATE_NO_DELEGATE`, `RLHF_`); unclear how they alter `gate-check`. -> Resolved in R2 revision: every pinned env flag's exact purpose is explicitly documented and unused `THUMBGATE_IN_PRECISION_PROBE` was removed.
2. **Major** (Plan §1/3/4): Assumed `gate-check` stdin/stdout JSON schemas and `--pkg-root`. -> Resolved in R2 revision: explicit stdin/stdout JSON schemas and `--pkg-root` usage are now documented in Plan §3-§4.
3. **Nit** (Plan §4/Files): Undefined repo terms (`EGM-protected path`, `test:proof:truth`, `package-budget receipt`, `tp`). -> Resolved in R2 revision: spelled out in plain language.

Blockers: 0
Verdict: GO
