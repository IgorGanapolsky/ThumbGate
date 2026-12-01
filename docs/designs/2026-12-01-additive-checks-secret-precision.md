# Additive checks pass self-protect; secret guard stops flagging templates and prose

## Overview

Two fixes from Claude's 1 Dec 2026 field critique (items 2 and 4 of six; the critique itself lives in the project chat, not in the repo):

- Self-protect lets an edit to a gate file through when it only appends narrow, new warn-only checks.
- The secret guard stops treating example env files and plain prose as secrets.

A third change makes the first one safe: a matched warning no longer ends evaluation, so a newly added warn-only check can never hide a stronger gate or a stronger check that runs after the gate list.

## Terms

- **Gate:** one entry in a `gates` array in a JSON file under `config/gates/`. It has an `id`, a `pattern` (a regular expression), optional `toolNames`, and an `action`.
- **Actions:** `block` (deny the call), `approve` (ask a human; in an autonomous run with nobody to ask, it fails closed as a deny), `warn` (allow, with a message), `log` (allow, record only).
- **Posture:** `applyEnforcementPosture` turns a deny or approve into a warning unless it must stay. This default is **warn-by-default**. **Strict mode** (`THUMBGATE_STRICT_ENFORCEMENT=1`) keeps every deny and approve.
- **Hard block:** a gate whose deny survives warn-by-default: the default list `DEFAULT_HARD_BLOCK_GATE_IDS` (force-push, `rm -rf ~`, bulk destroy and similar), an **overridable block** (`protected-branch-push`, which `thumbgate unblock` can lift for a time), a gate a user opted in with `THUMBGATE_HARD_BLOCK_GATES`, or a proven lesson gate. `isDefaultHardBlock(result)` answers this. `gate.hardDeny` is only a label: posture does not read it.
- **Owner override:** `thumbgate unblock <id>` writes a time-boxed, audited override that turns one non-catastrophic gate into a warning.
- **Hard floor / self-protect:** checks that run before any gate list. The four self-protect gates (`self-protect-config`, `-kill`, `-env-override`, `-hooks-disable`) deny edits to ThumbGate's own config, hooks and process. A **protected approval** (`thumbgate protect`) lets a named file be edited for a while.
- **Gate merge order** (`loadGatesConfig`): primary file (`config/gates/default.json`), auto-promoted gates, lesson checks (proven ones first), `THUMBGATE_EXTRA_GATES` files, shared-tree profile, harness file (`THUMBGATE_HARNESS_CONFIG` or the harness selector). The first gate that decides wins.
- **Post-list checks:** after the gate list, `evaluateGatesInner` runs the memory guard, the workflow sentinel and the broker-receipt check. `evaluateGates` then runs the brand-standards hook and, for a wrapped command, a second pass on its canonical form.
- **Stronger than a warning** (`outranksWarn`): a deny that survives posture (strict mode or `isDefaultHardBlock`), or an approve in strict mode with approval gates on (`THUMBGATE_APPROVAL_GATES` is not `0`). Anything posture would turn into a warning anyway is not stronger.

## The Problem

1. **Self-protect blocks stricter edits.** `matchSelfProtectHardFloor` (in `scripts/gates-engine.js`) denies every Edit, Write and MultiEdit to `config/gates/**` unless a protected approval is active. An agent that tried to turn on a PR diagram check was refused, although the edit only made enforcement stricter.
2. **Secret guard false alarms.**
   - Reading `.env.example` was denied. `SECRET_FILE_PATTERNS.env_file` in `scripts/secret-scanner.js` matched every `.env.*` name, and the content scan flagged the placeholder `github_pat_for_...` in the repo's own `.env.example` as a fine-grained token.
   - Prose in a user prompt was redacted: the `bearer_token` pattern in `scripts/secret-redaction.js` matched the bare word "token" followed by any 16+ character word ("token verification-required").
3. **First-match masking.** Both gate loops returned on the first matching gate, including a `warn`, and skipped the post-list checks. Gates loaded after the primary file (auto-promoted, lesson, extra-gates, harness) come after it. A warning appended to the primary file that matches the same call as a later hard block would turn that block into a warning. Letting additive edits through self-protect without fixing this would open a loosening path.

## Goals

- An edit that only appends new, narrow `warn` gates to a gate file passes self-protect with no approval.
- Any edit that removes, reorders, changes or loosens an existing gate, changes other keys, appends a `block`, `approve` or `log` gate, or writes a new file with keys other than `version` and `gates`, is still denied.
- No appended gate can weaken the decision for any call: a stronger later gate or post-list check still decides.
- Reading `.env.example`, `.env.sample`, `.env.template`, `.env.dist`, `.env.defaults` and `.env.tpl` is not treated as secret access. `.env` and `.env.<env>` still are. Sending any `.env*` file off the machine is still blocked.
- Prose is not redacted. Header credentials (plain or quoted JSON) and real tokens still are.

## Non-Goals

- Bash edits of gate files (`jq`, `cat >`) stay fully protected; only Edit, Write and MultiEdit are judged.
- No change to `self-protect-hooks-disable` (settings hooks already have an additive "ask" path).
- No new block log or report (that is a separate change).
- Fixing the generic content pattern's word boundaries in `secret-scanner.js` (see Accepted trade-offs).

## Critical User Journeys (CUJs)

### CUJ 1: Agent turns on a new check
An agent appends `{ "id": "pr-diagram-check", "toolNames": ["Bash"], "pattern": "gh\\s+pr\\s+create", "action": "warn", ... }` to `config/gates/default.json` with Edit. Self-protect returns null, and the gate applies from the next call. A new file such as `config/gates/team.json` is also allowed, but it only applies once a loader reads it (for example through `THUMBGATE_EXTRA_GATES`).

### CUJ 2: Agent tries to loosen a check through the same path
The agent changes an existing gate's action, removes a gate, puts a new gate in front, adds `allowPaths`, reuses any id in use (in the same directory, in the merged config, or a reserved id such as `force-push` or `financial-control`), appends a gate with no pattern or a pattern that matches the empty string, appends a `block` or `approve` gate, or writes `{ "gates": [...], "verifiers": [] }` as a new `claim-verifiers.json`. Self-protect denies as before.

### CUJ 3: Appended warning overlaps a later gate
A warn gate in the primary file and a block gate in a harness file both match the Bash command `ship-it-now`. In strict mode, or with the block opted in as a hard block, the call is denied by the harness gate. In default mode the block would be demoted anyway, so the first warning is reported.

### CUJ 4: Agent reads the env template
`Read .env.example` and `cat .env.example` are allowed. `Read .env` and `Read .env.production` are still denied. `curl -F f=@.env.example ...` is still blocked by `secret-egress`.

### CUJ 5: Prompt mentions tokens in prose
"i did: the token verification-required step" is stored unredacted. `Authorization: Bearer aaaa...` and `{"Authorization": "Bearer aaaa..."}` (no digits) are still redacted.

## Technical Plan (Architecture)

### Additive gate-file edits (`gateConfigEditOnlyAddsChecks`)
New function in `scripts/gates-engine.js`, called from `matchSelfProtectHardFloor` for `self-protect-config`. It returns true only when all of these hold:

- The target is an absolute, normalized path matching `config/gates/[profiles/]<name>.json`. Neither the file nor its directory is a symlink (`fs.realpathSync` equals the path).
- The resulting text parses as JSON with a `gates` array. For Write it is the new content. For Edit and MultiEdit it is the current file with each edit applied using the same exact-match rule as `settingsEditKeepsGuard`: `old_string` must occur exactly once, or at least once with `replace_all`.
- For an existing file, every top-level key other than `gates` is deep-equal to before. A new file may hold only `version` and `gates`, so it can never become another loader's config (`claim-verifiers.json` reads `verifiers`).
- The old gates are a deep-equal prefix of the new gates (for a new file, the empty list), and at least one gate was appended.
- Each appended gate:
  - is an object with a string id that no other gate uses: not in the same file, not in any `config/gates/*.json` or `config/gates/profiles/*.json` beside it, not in the merged config `loadGatesConfig()` returns, and not in a reserved set (default hard block, overridable block, unconditional floor, catastrophic declarative, self-protect);
  - has action `warn`;
  - has a narrow `pattern`: a non-empty string of at most 400 characters that compiles, does not match the empty string or a single space, and has no nested quantifier like `(a+)+`;
  - has no key matching `/allow|bypass|exempt|skip|unless|override|disable|ignore|except/i`.

Any read or parse error returns false, which keeps the guard.

### Warnings no longer end evaluation
In both gate loops, a matched `warn` (and an `approve` while approval gates are off, which is only a warning) records its stat and audit row as before, then is stored as `pendingWarn` and the scan continues. Later:

| First match | Later match | Result |
| --- | --- | --- |
| warn | another warn, a `log`, or a block/approve that posture would demote | the first warning; the later gate is skipped and records nothing |
| warn | a block that is a hard block, or any block in strict mode | the later deny |
| warn | an approve in strict mode with approval gates on | the later approve |
| warn | nothing else | the first warning |
| block or approve | anything | unchanged: the first one decides |

The post-list checks follow the same rule through `outranksWarn`. They run after a warning, and a memory-guard deny, a workflow-sentinel result or a broker-receipt deny replaces the warning only if it is stronger. `evaluateGates` and `evaluateGatesAsync` also keep going after a warning: the brand-standards hook and the canonical-form pass still run, and their result replaces the warning only if it is stronger.

Because appended gates can only be `warn`, an appended gate can never end the scan, so it cannot stand in front of anything.

### Hard blocks first
`loadGatesConfig` moves default hard-block and overridable-block gates to the front of the merged list, keeping order within each group. The self-protect ids are excluded, because the hard floor checks those before the list. This guards against gates that already exist and do end the scan (a demotable `block` or `approve` listed earlier in the primary file, or a promoted gate) hiding a hard block.

### Secret guard precision
- `scripts/secret-scanner.js`: `env_file` and `INTERPRETER_SECRET_PATH_RE` exclude the template suffixes. `github_fine_grained_pat` requires a digit.
- `config/gates/default.json`: only `env-file-edit` (a warning about editing env files) gets the same negative lookahead. `secret-egress` and `five-walls-unverified-credentials-egress` keep matching every `.env*` name, so sending a template off the machine is still blocked. `public/js/connect-panel.js` holds a copy of `secret-egress` for the dashboard and is unchanged.
- `scripts/secret-redaction.js`: a new first pattern redacts anything after an explicit `Authorization: Bearer|Token|Basic`, with optional quotes around the header name and value (JSON headers). The bare `Bearer|Token` pattern then needs a digit or 32+ characters. `github_fine_grained_pat` needs a digit.

## Detailed Implementation Plan

1. Add `gateConfigEditOnlyAddsChecks`, `addedGatePatternIsNarrow`, `gateIdsInUse`, `ADDABLE_GATE_ACTIONS`, `NEW_GATE_FILE_KEYS`, `LOOSENING_GATE_KEY_RE` and `NESTED_QUANTIFIER_RE`. Call the check in `matchSelfProtectHardFloor` and export it.
2. Add `outranksWarn` (exported). Add `pendingWarn` to both loops, checked before the owner-override check. Gate the post-list checks with `decides(result)`, and return `pendingWarn` before the final allow audit.
3. In `evaluateGates`/`evaluateGatesAsync`, keep running the brand-standards hook and the canonical pass after a warning.
4. Reorder hard blocks at the end of `loadGatesConfig`.
5. Apply the secret-guard pattern changes in `secret-scanner.js`, `secret-redaction.js` and the `env-file-edit` gate.
6. Tests in `tests/claude-critique-fixes.test.js` (registered in `package.json`): CUJ 1 to 5, the CUJ 2 deny list (including no pattern, `.*`, `(a+)+$`, too long, a sibling's id, a packaged id, a floor id), new-file extra keys, symlinks, the outcome table in default mode, opted-in hard block, strict mode and strict mode with approval gates off, hard-block ordering, plain and JSON header redaction.
7. Changeset `.changeset/self-protect-additive-env-example.md`.

## Alternatives Considered

### Alternative A: Turn additive edits into an "ask" instead of allowing them
Matches the settings-hook path, but autonomous runs (the reported case) have no one to ask and would still be refused.

### Alternative B: Allow appended `block` and `approve` gates too
Tried first. A demoted block or an approve ends the scan and can hide a later stronger gate, or in strict mode turn a later deny into a prompt. Limiting additions to `warn` removes that path.

### Alternative C: Prove an added pattern cannot overlap any later block
Regex overlap is undecidable in general and would be slow and fragile.

### Alternative D: Skip content scanning for any `*.example` file
Simpler, but a real secret pasted into a template would go unnoticed. Fixing the token pattern keeps the scan.

### Alternative E: Evaluate every gate and return the strongest result after posture
Cleanest in theory. It would mean moving posture into the loop and recording stats for every matching gate, which changes the stats that self-improve tunes on and every reported gate id. `pendingWarn` changes only calls where a warning matched first.

### Alternative F: Instead of reordering, give hard blocks their own pass before the list
Equivalent in effect, but it duplicates the matching code. Reordering keeps one loop.

## Risks and limits

- **Broad or slow patterns.** An appended pattern runs on every call. The narrowness checks catch the empty match and the common catastrophic shape, but not every slow regex. A hook that times out lets the tool call proceed in Claude Code (hooks fail open on timeout), so a slow pattern weakens enforcement for that call. The 400-character limit and the review of gate files in PRs are the remaining guard.
- **Race.** The check reads the gate file when the hook runs and the edit lands after. A concurrent writer could change the file in between; the edit would then be judged against an older text. An Edit then fails if its `old_string` no longer matches. A Write could drop a gate the other writer added in between; that is the same lost-update risk as any two concurrent writes to one file, and the other writer's gate was itself only an addition.
- **Stats and audit.** When a warning is replaced by a stronger result, both are recorded (the warning first). Skipped later gates record nothing.
- **Latency.** After a warning the loop runs the remaining matchers and the post-list checks (numbers under Non-Functional Requirements).

## Non-Functional Requirements

- Latency (Linux cloud container, default config, mean of 100 sync `evaluateGates` calls): a Bash command that matches a warn gate early (`docker push x/y`, `deploy-version-drift-risk`) went from 3.5 ms to 19.0 ms, because it now scans the rest of the list and runs the post-list checks. A command that matches nothing stayed at about 17 ms (16.9 before, 16.8 after). So a warned call now costs about what an allowed call already cost; the hook's time limit is seconds, not milliseconds.
- Fail closed: every error in the additive check returns false (guard kept).

## Accepted trade-offs

- A later gate's warning is not reported when an earlier warning matched first (unchanged: the first warning wins).
- The digit requirement could miss a fine-grained PAT with no digits; the chance for an 82-character base62 token is under one in a million. A bare `Bearer`/`Token` credential with no digit and under 32 characters is no longer redacted; header forms still are.
- Template env files are read without a path deny. The content scan's generic pattern does not match UPPER_SNAKE names such as `DB_PASSWORD=`, so a real value pasted into a template is only caught by provider-specific patterns. Fixing the generic pattern touches every scan and is a separate change. Sending templates off the machine stays blocked.
- Gate regexes are case-sensitive and the scanner's are not, so `.env.EXAMPLE` reads are allowed by the scanner and still warned about by `env-file-edit`. Harmless; noted.
- With strict mode off and no hard block involved, decisions are unchanged. In strict mode, or with an opted-in hard block, a later stronger gate now decides where a warning used to (that is the fix).

## Files

- `scripts/gates-engine.js`
- `scripts/secret-scanner.js`
- `scripts/secret-redaction.js`
- `config/gates/default.json`
- `tests/claude-critique-fixes.test.js`
- `package.json`
- `.changeset/self-protect-additive-env-example.md`
