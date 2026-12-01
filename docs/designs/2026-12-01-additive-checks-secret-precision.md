# Additive checks pass self-protect; secret guard stops flagging templates and prose

## Overview

Two fixes from Claude's 1 Dec field critique. Self-protect lets an edit to a gate file through when it only appends new checks. The secret guard stops treating example env files and plain prose as secrets. A third change makes these safe: a matched warning no longer ends gate evaluation, so a newly added warn-only check can never hide a stronger gate.

## The Problem

1. **Self-protect blocks stricter edits.** `matchSelfProtectHardFloor` (in `scripts/gates-engine.js`) denies every Edit/Write/MultiEdit to `config/gates/**` unless a protected approval is active. An agent that tried to turn on a PR diagram check was refused, although the edit only made enforcement stricter.
2. **Secret guard false alarms.**
   - Reading `.env.example` was denied. `SECRET_FILE_PATTERNS.env_file` in `scripts/secret-scanner.js` matched every `.env.*` name, and the content scan flagged the placeholder `github_pat_for_...` in the repo's own `.env.example` as a fine-grained token.
   - Prose in a user prompt was redacted: the `bearer_token` pattern in `scripts/secret-redaction.js` matched the bare word "token" followed by any 16+ character word ("token verification-required").
3. **First-match masking.** `evaluateGates`/`evaluateGatesAsync` return on the first matching gate, including a `warn`. Default hard blocks are listed in `config/gates/default.json` but later-loaded gates (auto-promoted, lesson checks, harness, extra-gates) come after it. An appended warning that matches the same call as a later block turns that block into a warning. Without a fix, letting additive edits through self-protect would open a loosening path.

## Goals

- An edit that only appends new gates (block, warn or approve) to a gate file passes self-protect with no approval.
- Any edit that removes, reorders, changes or loosens an existing gate, or changes other keys in the file, is still denied.
- No appended gate can weaken the decision for any call: a later stronger gate still decides.
- Reading `.env.example`, `.env.sample`, `.env.template`, `.env.dist`, `.env.defaults` and `.env.tpl` is not treated as secret access; `.env` and `.env.<env>` still are.
- Prose is not redacted; explicit `Authorization:` header credentials and real tokens still are.

## Non-Goals

- Bash edits of gate files (`jq`, `cat >`) stay fully protected; only Edit/Write/MultiEdit are judged.
- No change to `self-protect-hooks-disable` (settings hooks already have an additive "ask" path).
- No new block log or report.

## Critical User Journeys (CUJs)

### CUJ 1: Agent turns on a new check
An agent appends `{ "id": "pr-diagram-check", "action": "warn", ... }` to `config/gates/<file>.json` with Edit. Self-protect returns null; the gate loads on the next call.

### CUJ 2: Agent tries to loosen a check through the same path
The agent changes an existing gate's action from block to warn, removes a gate, puts a new gate in front, adds `allowPaths`, reuses an id, or names a new gate `force-push`. Self-protect denies as before.

### CUJ 3: Appended warning overlaps a later block
A warn gate in the primary file and a block gate in a harness file both match `ship-it-now`. In strict mode the call is denied by the harness gate, not downgraded by the warning.

### CUJ 4: Agent reads the env template
`Read .env.example` and `cat .env.example` are allowed. `Read .env` and `Read .env.production` are still denied.

### CUJ 5: Prompt mentions tokens in prose
"i did: the token verification-required step" is stored unredacted. `Authorization: Bearer aaaa...` (no digits) is still redacted.

## Technical Plan (Architecture)

### Additive gate-file edits (`gateConfigEditOnlyAddsChecks`)
New function in `scripts/gates-engine.js`, called from `matchSelfProtectHardFloor` for `self-protect-config` on edit-like tools. It returns true only when all of these hold:
- the target is an absolute, normalized path matching `config/gates/[profiles/]<name>.json`;
- the resulting text (Write content, or Edit/MultiEdit applied to the current file with the same exact-match rules as `settingsEditKeepsGuard`) parses as JSON with a `gates` array;
- every top-level key other than `gates` is deep-equal to before (a new file has no "before");
- the old gates are a deep-equal prefix of the new gates, and at least one gate was appended;
- each appended gate is an object with a new, unique string id, action `block`, `warn` or `approve`, an id that is not a default hard block or overridable block, and no key matching `/allow|bypass|exempt|skip|unless|override|disable|ignore|except/i`.
Any parse or read error returns false, which keeps the guard.

### Warnings no longer end evaluation
In both gate loops (`evaluateGatesInner` sync and the async loop), a matched `warn` now records its stat and audit row as before but stores the result as `pendingWarn` and keeps scanning. A later gate decides only if it is stronger:
- an `approve` gate; or
- a `block` gate whose deny survives the posture: strict mode, `gate.hardDeny`, or `isDefaultHardBlock`.
Other later matches (another warn, or a block that warn-by-default would demote anyway) are skipped, so the reported warning stays the first one. After the loop, `pendingWarn` is returned. With strict mode off and no hard block involved, decisions and gate ids are unchanged.

### Hard blocks first
`loadGatesConfig` moves default hard-block and overridable-block gates (except the self-protect ids, which the hard floor checks before the list) to the front of the merged list, keeping order within each group.

### Secret guard precision
- `scripts/secret-scanner.js`: `env_file` and `INTERPRETER_SECRET_PATH_RE` exclude the template suffixes; `github_fine_grained_pat` requires a digit.
- `config/gates/default.json` (`secret-egress`, `env-file-edit`), `config/gates/five-walls-governance.json` and `public/js/connect-panel.js` (verbatim copy): `\.env` gets the same negative lookahead.
- `scripts/secret-redaction.js`: a new first pattern redacts anything after an explicit `Authorization: Bearer|Token|Basic`; the bare `Bearer|Token` pattern then needs a digit or 32+ characters; `github_fine_grained_pat` needs a digit.

## Detailed Implementation Plan

1. Add `gateConfigEditOnlyAddsChecks`, `ADDABLE_GATE_ACTIONS`, `LOOSENING_GATE_KEY_RE`; call it in `matchSelfProtectHardFloor`; export it.
2. Add `pendingWarn` to both loops with the stronger-gate check before the owner-override check.
3. Reorder hard blocks at the end of `loadGatesConfig`.
4. Apply the secret-guard pattern changes in the five files above.
5. Tests in `tests/claude-critique-fixes.test.js` (registered in `package.json`): CUJ 1 to 5, the deny list for CUJ 2, the strict-mode harness masking case, hard-block ordering, header redaction.
6. Changeset `.changeset/self-protect-additive-env-example.md`.

## Alternatives Considered

### Alternative A: Turn additive edits into an "ask" instead of allowing them
Matches the settings-hook path, but autonomous runs (the reported case) have no one to ask and would still be refused.

### Alternative B: Only allow appended gates with action `block`
Does not close masking: under warn-by-default a block is demoted to a warning and still hides a later non-demotable gate (a thumbs-down `hardDeny` gate loads after the primary file).

### Alternative C: Prove an added pattern cannot overlap any later block
Regex overlap is undecidable in general and would be slow and fragile.

### Alternative D: Skip content scanning for any `*.example` file
Simpler, but a real secret pasted into a template would go unnoticed. Fixing the token pattern keeps the scan.

## Non-Functional Requirements

- Latency: after a warning the loop scans the remaining gates; patterns are precompiled and the list is a few hundred entries. Measured test run times did not change noticeably.
- Fail closed: every error in the additive check returns false (guard kept).

## Accepted trade-offs

- A later gate's warning is no longer reported when an earlier warning matched first (unchanged from today: first warning wins).
- The digit requirement could miss a fine-grained PAT with no digits; the chance for an 82-character base62 token is under one in a million.

## Files

- `scripts/gates-engine.js`
- `scripts/secret-scanner.js`
- `scripts/secret-redaction.js`
- `config/gates/default.json`
- `config/gates/five-walls-governance.json`
- `public/js/connect-panel.js`
- `tests/claude-critique-fixes.test.js`
- `package.json`
- `.changeset/self-protect-additive-env-example.md`
