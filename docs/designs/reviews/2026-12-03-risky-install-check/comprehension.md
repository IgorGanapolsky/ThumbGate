---
review: comprehension
reviewer: egm-comprehension
doc: docs/designs/2026-12-03-risky-install-check.md
doc_sha256: 6677b9350abba534e88f69e2714d842230e4475c513bae158eac35c1e9b138db
reviewer_run: a58832d8f664d40c0
verdict: GO
blockers: 0
---

# Comprehension review (Goldfish, doc only)

Reviewer's summary: an opt-in, warn-only check, on when `THUMBGATE_RISKY_INSTALLS` is truthy, that reads shell-tool commands for four risky install shapes (URL or git source, custom registry or index, install scripts for every package, system-wide or sudo installs); the first match gives a `warn` under gate `risky-install` with the reason and a safer alternative. Wired into the content-warnings loop in `gates-engine.js`; no config change.

## Findings

1. **Major**: Plan step 2 calls `evaluateRiskyInstall(input)` without `env`, but the design gates on `env.THUMBGATE_RISKY_INSTALLS`. Can the check ever turn on? **Resolved:** the doc now says `env` defaults to `process.env` (it does in the code: `env = process.env`).
2. **Major**: the `custom-registry` rule says "other than `https://registry.npmjs.org`" while the quiet list uses a trailing slash; normalization is not stated. **Resolved:** the doc now states the rule: the allowed value is matched as a prefix followed by `/`, whitespace or end of text (npm), and `https://pypi.org/simple` as a prefix (PyPI); other spellings (http, other case, quotes) warn.
3. **Nit**: which input field holds the tool name. **Resolved:** `tool_name` (or `toolName`).
4. **Nit**: why a warn-only check sits in `evaluateUnconditionalHardFloorRaw`. **Resolved:** one clause added (that function also hosts the existing never-blocking content checks).
5. **Nit**: packaging ceilings. **Resolved:** only the module ships in the npm package; both ceilings count shipped/public files, so each goes up by one.
6. **Nit**: where fire counts are read. **Resolved:** `npx thumbgate blocks --all` and gate stats (`byGate['risky-install']`).
7. **Nit**: source link for Snyk. **Resolved:** competitor-watch note cited by path; Snyk named as the 1 Dec preview.
8. **Nit**: middle of a command over 20,000 characters is unread. **Resolved:** added under Accepted trade-offs.

Verdict: GO
