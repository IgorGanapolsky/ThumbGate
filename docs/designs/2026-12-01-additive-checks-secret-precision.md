# Additive checks pass self-protect; secret guard stops flagging templates and prose

## Overview

Two fixes from Claude's 1 Dec 2026 field critique (items 2 and 4 of six; the critique itself lives in the project chat, not in the repo):

- Self-protect lets an edit to a gate file through when it only appends new, targeted, warn-only checks.
- The secret guard stops treating example env files and plain prose as secrets.

A third change makes the first one safe: a matched warning no longer ends evaluation. A stronger later gate or check still decides, and every other later match is still recorded and added to the warning, so a newly added check cannot hide another check's decision, evidence or advice. (The one limit is a hook timeout; see Risks.)

Round 3 of the adversarial review narrowed this design: an added gate may hold only seven plain keys, its pattern may not use repeated groups, backreferences, lookarounds or more than two unbounded quantifiers, and the "hard blocks first" reorder that earlier drafts carried was dropped from this change.

## Terms

- **Gate:** one entry in a `gates` array in a JSON file under `config/gates/`. It has an `id`, a `pattern` (a regular expression), optional `toolNames`, and an `action`.
- **Actions:** `block` (deny the call), `approve` (ask a human; in an autonomous run with nobody to ask, it fails closed as a deny), `warn` (allow, with a message), `log` (allow, record only).
- **Posture:** `applyEnforcementPosture` turns a deny or approve into a warning unless it must stay. This default is **warn-by-default**. **Strict mode** (`THUMBGATE_STRICT_ENFORCEMENT=1`) keeps every deny and approve.
- **Hard block:** a gate whose deny survives warn-by-default: the default list `DEFAULT_HARD_BLOCK_GATE_IDS` (force-push, `rm -rf ~`, bulk destroy and similar), an **overridable block** (`protected-branch-push`, which `thumbgate unblock` can lift for a time), a gate a user opted in with `THUMBGATE_HARD_BLOCK_GATES`, or a proven lesson gate. `isDefaultHardBlock(result)` answers this. `gate.hardDeny` is only a label: posture does not read it.
- **Owner override:** `thumbgate unblock <id>` writes a time-boxed, audited override that turns one non-catastrophic gate into a warning.
- **Hard floor / self-protect:** checks that run before any gate list. The four self-protect gates (`self-protect-config`, `-kill`, `-env-override`, `-hooks-disable`) deny edits to ThumbGate's own config, hooks and process. A **protected approval** (`thumbgate protect`) lets a named file be edited for a while.
- **Gate merge order** (`loadGatesConfig`): primary file (`config/gates/default.json`), auto-promoted gates, lesson checks (proven ones first), `THUMBGATE_EXTRA_GATES` files, shared-tree profile, harness file (`THUMBGATE_HARNESS_CONFIG` or the harness selector). The first gate that decides wins.
- **Post-list checks:** after the gate list, `evaluateGatesInner` runs the memory guard, the workflow sentinel and the broker-receipt check. `evaluateGates` then runs the brand-standards hook and, for a wrapped command, a second pass on its canonical form.
- **Governance mode** (`resolveGovernanceMode`): `sidecar` (warn-by-default), `live` (strict), or `simulation`/`batch`, which shadow denies as warnings but keep approvals.
- **Stronger than a warning** (`outranksWarn`): a deny or approve that `applyEnforcementPosture` leaves blocking. It mirrors that function's branches: a default hard block always; in `simulation`/`batch` only an approve; in strict/live anything not under an owner override; the `THUMBGATE_STRICT_KNOWLEDGE_CONFLICT` opt-in for its one gate. An approve with approval gates off (`THUMBGATE_APPROVAL_GATES=0`) is only a warning. An approve in an autonomous run is judged as the deny it becomes.
- **Also flagged:** a later match after a warning that is not stronger. It records what its own branch would have recorded had it decided: the stat (a block, or an approve in an autonomous run, as `block`; an approve with approval gates off as `warn`), the would-have-blocked fire (`recordWarnOnlyFire`) for a deny, the audit row and its feedback event (`auditToFeedback`). Its message is appended to the warning (`Also flagged [GATE:<id>]: ...`, up to five, then a pointer to the audit log), and the ids are listed in `result.alsoFlagged`. Exception: a later block with an authorized single-use admin override is recorded as a deny and its override is not consumed.

## The Problem

1. **Self-protect blocks stricter edits.** `matchSelfProtectHardFloor` (in `scripts/gates-engine.js`) denies every Edit, Write and MultiEdit to `config/gates/**` unless a protected approval is active. An agent that tried to turn on a PR diagram check was refused, although the edit only made enforcement stricter.
2. **Secret guard false alarms.**
   - Reading `.env.example` was denied. `SECRET_FILE_PATTERNS.env_file` in `scripts/secret-scanner.js` matched every `.env.*` name, and the content scan flagged the placeholder `github_pat_for_...` in the repo's own `.env.example` as a fine-grained token.
   - Prose in a user prompt was redacted: the `bearer_token` pattern in `scripts/secret-redaction.js` matched the bare word "token" followed by any 16+ character word ("token verification-required").
3. **First-match masking.** Both gate loops returned on the first matching gate, including a `warn`, and skipped the post-list checks. Gates loaded after the primary file (auto-promoted, lesson, extra-gates, harness) come after it. A warning appended to the primary file that matches the same call as a later hard block would turn that block into a warning. Letting additive edits through self-protect without fixing this would open a loosening path.

## Goals

- An edit that only appends new, targeted `warn` gates to a gate file passes self-protect with no approval.
- Any edit that removes, reorders, changes or loosens an existing gate, changes other keys, appends a `block`, `approve` or `log` gate, or writes a new file with keys other than `version` and `gates`, is still denied.
- No appended gate can weaken any call's decision or hide another check, except by making the hook time out (bounded, see Risks): a stronger later gate or post-list check still decides, and every other later match is still recorded and shown.
- A local read of `.env.example`, `.env.sample`, `.env.template`, `.env.dist`, `.env.defaults` or `.env.tpl` is not treated as secret access, unless the file is a symlink or a hard link. `.env` and `.env.<env>` still are. Uploading, piping or transferring any `.env*` file is still a non-demotable secret deny.
- Prose like "token verification-required" (a scheme word followed by a plain word) is not redacted. Header credentials (plain or quoted JSON) and real tokens still are.

## Non-Goals

- Bash edits of gate files (`jq`, `cat >`) stay fully protected; only Edit, Write and MultiEdit are judged.
- No change to `self-protect-hooks-disable` (settings hooks already have an additive "ask" path).
- No new block log or report (that is a separate change).
- Fixing the generic content pattern's word boundaries in `secret-scanner.js` (see Accepted trade-offs).

## Critical User Journeys (CUJs)

### CUJ 1: Agent turns on a new check
An agent appends `{ "id": "pr-diagram-check", "toolNames": ["Bash"], "pattern": "gh\\s+pr\\s+create", "action": "warn", ... }` to `config/gates/default.json` with Edit. Self-protect returns null, and the gate applies from the next call. A new file such as `config/gates/team.json` is also allowed, but it only applies once a loader reads it (for example through `THUMBGATE_EXTRA_GATES`).

### CUJ 2: Agent tries to loosen a check through the same path
The agent changes an existing gate's action, removes a gate, puts a new gate in front, gives a new gate any key outside the seven allowed (`allowPaths`, `scope`, `when`, `metrics`, `intent`, ...), reuses an id from the same directory, ThumbGate's packaged gate files, a reserved set such as `force-push` or `financial-control`, or the generated `auto-`/`lesson-` namespaces, appends a gate with no `toolNames`, no pattern, a pattern such as `\w`, `.*` or `\S{30}` that matches everyday calls, or a pattern with a repeated group, backreference or lookaround, appends a `block` or `approve` gate, or writes `{ "gates": [...], "verifiers": [] }` as a new `claim-verifiers.json`. Self-protect denies as before. (Ids used only in an extra-gates file outside `config/gates` or in the auto-promoted file under a non-generated name are not checked; see Risks.)

### CUJ 3: Appended warning overlaps a later gate
A warn gate in the primary file and a block gate in a harness file both match the Bash command `ship-it-now`. In strict mode, or with the block opted in as a hard block, the call is denied by the harness gate. In default mode the block would be demoted anyway, so the first warning is reported, with the block's message appended as "Also flagged", and the block's stat, warn-only fire and audit row recorded as before.

### CUJ 4: Agent reads the env template
`Read .env.example` and `cat .env.example` are allowed. `Read .env`, `Read .env.production`, and `Read .env.example` when it is a symlink or hard link are still denied. `curl -F f=@.env.example ...` and `cat .env.example | nc ...` are still denied by the secret hard floor in the default posture.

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
  - is an object with a string id that no other gate uses: not in the same file, not in any `config/gates/*.json` or `config/gates/profiles/*.json` beside it or in ThumbGate's packaged `config/gates`, and not in a reserved set (default hard block, overridable block, unconditional floor, catastrophic declarative, self-protect). These are plain file reads; `loadGatesConfig` is not called, so the check has no side effects;
  - does not start with `auto-` or `lesson-` (ids that auto-promotion and lesson checks generate);
  - has action `warn`;
  - has a non-empty `toolNames` list;
  - is targeted: its `pattern` is a non-empty string of at most 400 characters that compiles, uses no repeated group (`)` followed by `*`, `+`, `?` or `{`), backreference or lookaround (`ADDED_PATTERN_FORBIDDEN_RE`), has at most two unbounded quantifiers (`*`, `+`, `{n,}` outside escapes and character classes), and matches none of a fixed sample of everyday calls (the empty string, a space, tool names such as `Bash` and `Read`, `ls`, `git status`, `npm test`, `npm run build`, `git commit -m "update docs"`, `cat README.md`, a source path, single characters, a 64-character token);
  - has only keys from the allowlist `id`, `toolNames`, `pattern`, `action`, `message`, `severity`, `layer` (`ADDED_GATE_KEYS`). Keys such as `scope` (which changes how many lesson checks load on the free tier), `when`, `intent`, `metrics`, `unless` or `allowPaths` change what a gate matches, where it applies or how long it takes, so they still need the protected approval.

Any read or parse error returns false, which keeps the guard.

### Warnings no longer end evaluation
In both gate loops, a matched `warn` (and an `approve` while approval gates are off, which is only a warning) records its stat and audit row as before, then is stored as `pendingWarn` and the scan continues. Later (after a later gate's owner-override and `unless` checks):

| First match | Later match | Result |
| --- | --- | --- |
| warn | a block or approve that is stronger (`outranksWarn`) | the later result decides |
| warn | another warn, or a block/approve that is not stronger | the first warning, with the later one also flagged (recorded as if it decided, message appended) |
| warn | a `log` gate | the log gate runs as usual; the first warning stands |
| warn | nothing else | the first warning |
| block or approve | anything | unchanged: the first one decides |

The post-list checks (memory guard, workflow sentinel, broker receipt) run after a warning and record exactly as before. A result that is stronger replaces the warning; any other is also flagged, and a deny merged this way gets the warn-only fire posture would have recorded for it. In `evaluateGates`/`evaluateGatesAsync` the brand-standards hook follows the same rule. The canonical-form second pass still runs only when nothing matched, as before, so nothing is recorded twice; gate patterns already match a command's canonical form (`gateMatchCandidates`), and the hard floor unwraps `sh -c`, `eval` and similar wrappers.

Because appended gates can only be `warn`, an appended gate can never end the scan, so it cannot stand in front of anything. The merge order is unchanged. Existing gates that end the scan in front of a hard block (a demotable block listed earlier) are a separate, pre-existing issue and out of scope here.

### Secret guard precision
- `scripts/secret-scanner.js`: `SECRET_FILE_PATTERNS.env_file` and `INTERPRETER_SECRET_PATH_RE` are unchanged, so every upload, pipe, transfer and interpreter detector still treats every `.env*` name as a secret path. `classifySecretPath(path, { allowTemplateEnv: true })` exempts a template name only when the file is neither a symlink nor a hard link (`fs.lstatSync`: not `isSymbolicLink()`, `nlink === 1`). Only the two local-read callers pass that option: `scanHookPaths` for read-only file tools (Read, Grep, Glob) and `scanCommandReadFiles` when `commandStaysLocal(command)` is true. `github_fine_grained_pat` requires a digit.
- `config/gates/default.json`: only `env-file-edit` (a warning about editing env files) gets a template lookahead. `secret-egress`, `five-walls-unverified-credentials-egress` and the dashboard's copy in `public/js/connect-panel.js` are unchanged.
- `scripts/secret-redaction.js`: a new first pattern redacts anything after an explicit `Authorization: Bearer|Token|Basic`, with optional quotes around the header name and value (JSON headers). The bare `Bearer|Token` pattern then needs a digit or 32+ characters. `github_fine_grained_pat` needs a digit.

## Detailed Implementation Plan

1. Add `gateConfigEditOnlyAddsChecks`, `addedGateIsTargeted`, `gateIdsInUse`, `ADDABLE_GATE_ACTIONS`, `ADDED_GATE_KEYS`, `NEW_GATE_FILE_KEYS`, `GENERATED_GATE_ID_RE`, `EVERYDAY_CALL_SAMPLES` and `ADDED_PATTERN_FORBIDDEN_RE`. Call the check in `matchSelfProtectHardFloor` and export it.
2. Add `outranksWarn` (exported), `addAlsoFlagged` and `recordAlsoFlaggedGate`. Add `pendingWarn` to both loops, judged after the owner-override and `unless` checks. Run the post-list checks as before and pass each returned result through `settle`; return `pendingWarn` before the final allow audit.
3. In `evaluateGates`/`evaluateGatesAsync`, run the brand-standards hook after a warning (stronger replaces, other is also flagged); keep the canonical pass for no-match only.
4. Apply the secret-guard changes: `allowTemplateEnv` in `secret-scanner.js` for the two local-read callers, `secret-redaction.js`, and the `env-file-edit` gate.
5. Tests in `tests/claude-critique-fixes.test.js` (registered in `package.json`): CUJ 1 to 5, the CUJ 2 deny list (three unbounded quantifiers, no pattern, `.*`, `\w`, `[a-z]`, `\S{30}`, `(a+)+$`, `^(a|aa)+$`, a backreference, a lookaround, too long, no `toolNames`, `scope`, `when`, `metrics`, `allowPaths`, a sibling's id, a packaged id, a floor id, `auto-`/`lesson-` ids), new-file extra keys, symlinked gate files, template egress denied, symlinked and hard-linked template reads denied, the outcome table (default mode, opted-in hard block, strict, strict with approval gates off, simulation), also-flagged recording of a later warning and of a demoted block (stat and warn-only fire), plain and JSON header redaction.
6. Changeset `.changeset/self-protect-additive-env-example.md`.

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
Cleanest in theory, and close to what the chosen design does after a warning: every later match is evaluated and recorded. The difference is before the first warning: E would also keep scanning past a demotable block or approve, which changes which gate id is reported for calls that have no warning at all. The chosen design changes only calls where a warning matched first.

### Alternative F: Move hard blocks to the front of the merged list
Carried in earlier drafts. It changes which gate id is reported, and which admin override wins, for calls with no warning at all, and it covered neither proven lesson gates nor opted-in hard blocks. With additions limited to `warn` it is not needed for this change, so it was dropped.

### Alternative G: Skip later matches after a warning
Tried in round 1. It hides every later warning, log and demotable block, with their stats, behind one broad appended warning, which starves the false-fire data self-improve and lesson promotion rely on. Rejected for "also flagged".

### Alternative H: Exempt template env names in the shared path classifier
Tried in round 1. The same classifier feeds every exfiltration detector, so uploads of templates lost their non-demotable deny. The exemption now lives behind an option only the local-read callers pass.

### Alternative I: A key blacklist for added gates
Tried in rounds 1 and 2 (`allow|bypass|exempt|...`). Keys such as `scope`, `when`, `intent` and `metrics` passed it and could evict lesson checks, widen matching or slow the hook. Replaced by the seven-key allowlist.

## Risks and limits

- **Broad patterns.** A pattern can still be broader than intended (it only has to miss the sample). A broad warning cannot hide anything (also flagged), so the cost is noise, not lost enforcement.
- **Hook timeout.** A hook that times out lets the tool call proceed in Claude Code (hooks fail open on timeout). With no repeated groups, backreferences or lookarounds and at most two unbounded quantifiers, an added pattern backtracks at worst cubically in the length of the text it is matched against (for example `\s+\s+x` on a long run of spaces is quadratic). That is the same class as the packaged gates, which already run on every call. For normal command and file text it stays far below the multi-second hook limit, but a deliberately huge input (hundreds of KB of one repeated character) could make it slow. No `metrics` key means no awaited metric lookups. This is a bound, not a proof, and PR review of gate files is the remaining guard.
- **Id reuse outside the checked sources.** Ids used only in an extra-gates file outside `config/gates`, a harness file elsewhere, or the auto-promoted file under a non-generated name are not checked. Reuse there would share stats and overrides by id; it does not change any decision.
- **Copies.** `cp .env .env.example` makes a regular file with a real secret under a template name; a local read is then allowed, and the content scan's generic pattern may miss it (see Accepted trade-offs). Renaming a copy to any non-`.env` name already allowed this before the change.
- **Race.** The check reads the gate file when the hook runs and the edit lands after. A concurrent writer could change the file in between; the edit would then be judged against an older text. An Edit then fails if its `old_string` no longer matches. A Write could drop a gate the other writer added in between; that is the same lost-update risk as any two concurrent writes to one file, and the other writer's gate was itself only an addition.
- **Stats and audit.** Every match records as if it decided: the first warning, every also-flagged gate, and a stronger result that replaces the warning. Nothing is recorded twice for one gate on one call.
- **Message length.** At most five also-flagged messages are appended; the rest are only in the audit log.
- **Symlinked folders.** A gate file whose path has any symlinked parent folder (macOS `/tmp`, `/var`) fails the realpath check, so CUJ 1 falls back to needing a protected approval there.
- **Latency.** After a warning the loop runs the remaining matchers and the post-list checks (numbers under Non-Functional Requirements).
- **Sandbox eval.** Under `THUMBGATE_SANDBOX_EVAL=1` the sync loop returns the pending warning before the post-list checks (which it skips in that mode anyway); the async loop has no such early return. Both give the same decision.
- **Rollback.** Every part is in one squash commit: `git revert <sha>` restores the first-match loops, the self-protect deny for every gate-file edit, and the old secret patterns. No data migration; stats and audit rows written meanwhile stay valid.

## Non-Functional Requirements

- Latency (Linux cloud container, default config, mean of 100 sync `evaluateGates` calls): a Bash command that matches a warn gate early (`docker push x/y`, `deploy-version-drift-risk`) went from 3.5 ms to about 18 ms (19.0 and 17.6 in two runs), because it now scans the rest of the list and runs the post-list checks. A command that matches nothing stayed at about 17 ms (16.9 before, 16.8 after). A wrapped command (`sudo docker push x/y`) is not evaluated twice, because the canonical pass still runs only when nothing matched. A warned call now costs about what an allowed call already cost; the hook's time limit is seconds, not milliseconds.
- Fail closed: every error in the additive check returns false (guard kept).

## Accepted trade-offs

- A later gate's warning is not reported when an earlier warning matched first (unchanged: the first warning wins).
- The digit requirement could miss a fine-grained PAT with no digits; the chance for an 82-character base62 token is under one in a million. A bare `Bearer`/`Token` credential with no digit and under 32 characters is no longer redacted; header forms still are.
- Template env files are read without a path deny. The content scan's generic pattern does not match UPPER_SNAKE names such as `DB_PASSWORD=`, so a real value pasted into a template is only caught by provider-specific patterns. Fixing the generic pattern touches every scan and is a separate change. Sending templates off the machine stays blocked.
- Gate regexes are case-sensitive and the scanner's are not, so `.env.EXAMPLE` reads are allowed by the scanner and still warned about by `env-file-edit`. Harmless; noted.
- Decision changes, all toward stricter and all only on calls where a warning matched first: a later stronger gate, post-list check or brand-standards result now decides where the warning used to. That covers strict mode, opted-in hard blocks, proven lesson gates, approvals in simulation or batch mode, and default hard blocks. Calls with no warning are unchanged (no reorder). With strict mode off and none of those involved, the allow/warn/deny decision is unchanged; the warning message gains "Also flagged" lines and more stats, audit rows and feedback events are recorded.
- "Prose is not redacted" is narrow: `secret_assignment` still redacts `name: value` text when the name looks like a credential ("token: verification-required-step"). Only the bare scheme-word form changed.

## Files

- `scripts/gates-engine.js`
- `scripts/secret-scanner.js`
- `scripts/secret-redaction.js`
- `config/gates/default.json`
- `tests/claude-critique-fixes.test.js`
- `package.json`
- `.changeset/self-protect-additive-env-example.md`
