# Rules you write first, part 1: tighten-only engine core

Date: 2026-12-16. Status: revised after Elephant-Goldfish round 1 (all three reviewers NO-GO on the 2026-12-15 draft). Not yet re-reviewed. PR #6466.

## Problem

Today a ThumbGate block only exists after something goes wrong: a person thumbs down a call, and ThumbGate learns a rule from it. People want to write a rule before anything happens ("never run `make deploy-prod` in this repo", "ask me before `db migrate`") and have the hook enforce it on the next tool call.

The risk is the agent itself. It runs as the same OS user, can edit files and can run code. If an agent can weaken or delete a rule as easily as a person can write one, the rule is worthless. Round 1 proved four ways it could in the first draft: an exported `deleteRule(id, {approved: true})` any process could call, resetting trust by deleting the ledger, swapping the rules file for a symlink, and stepping out of the project with `cd` or a nested `.git`.

## Goals

1. A person (or an agent) can add a rule, or make one stricter, by editing a JSON file. It takes effect on the next hook call with no approval.
2. Nothing in part 1 can make a rule weaker, remove it or disable it. That includes the agent, the CLI and any exported function.
3. Every failure mode (broken file, unreadable ledger, failed save, symlinked file) fails closed with a message that says how to recover.
4. Be honest about what a hook can and cannot protect.

## Non-goals

- Loosening, deleting or disabling a rule. Part 2 adds that through the browser: a one-time link, an HttpOnly cookie and a typed APPROVE. The approval there will be a single-use nonce that the server holds, bound to the hash of the exact rule versions the person saw. The audit `by` field will come from that verified path, never from the caller. None of it ships here.
- A CLI or dashboard for rules (part 2), and turning plain-language descriptions into patterns (part 2).
- Editing learned (thumbs-down) rules. Part 1 does not touch them.
- Stopping a same-user process that runs outside the hook (see the threat model).

## Threat model

What the hook guards: tool calls an agent makes through a host that runs the ThumbGate PreToolUse hook (Claude Code, Cursor, Codex and others wired by `thumbgate init`). For each call, the hook decides allow, warn, ask or deny before the tool runs.

What it cannot guard: any process running as the same OS user outside the hook. That includes the person's own terminal, and code the agent got running through an allowed call, such as a script it wrote and then ran, `node -e`, `python -c` with a built-up path string, or a background job. Such a process can rewrite both ledger copies and the rules file. The self-protect gate below recognizes the common shell forms. It is a speed bump against a determined agent, not a sandbox. Real isolation needs a separate OS user or a key the agent cannot read, which is out of scope.

Protected, through the hook:
- No exported function loosens anything. An agent that `require`s the module finds no `deleteRule`, `editRule`, `disableRule`, `acceptFileChange` or `apiAction` (attack test B1).
- Authored block and ask rules are never unblockable: `thumbgate unblock <id>` does not lift them (B1).
- Hand-weakening or removing a rule in the file does not weaken enforcement, because every recorded version stays enforced.
- Deleting one ledger copy does not reset it (B2).
- A symlinked rules file or `.thumbgate` folder fails closed (B3).
- Changing cwd or adding a nested `.git` cannot drop a project's rules (B4).
- Quotes and backslashes cannot split a command word (M3).
- Shell commands that mutate rule state are refused (B2, B3).

## Proposed design

### Files and schema

Two scopes:
- **Project:** `<dir>/.thumbgate/rules.json`, which can be committed to share.
- **User:** `~/.thumbgate/rules.json`, which applies in every folder.

```json
{ "version": 1, "$comment": "optional", "rules": [
  { "id": "no-deploy", "pattern": "make\\s+deploy-prod", "action": "block", "reason": "Deploys go through the release train." },
  { "id": "ask-migrate", "pattern": "(?i)db\\s+migrate", "action": "ask", "reason": "Migrations need a person.", "tools": ["Bash"] } ] }
```

Field rules (any other field rejects the file):
- **version:** must be 1.
- **id:** `^[a-z0-9][a-z0-9._-]{1,63}$`, unique within the file.
  - Ids of built-in gates (`config/gates/default.json`), `authored-rules-invalid` and `authored-rules-self-protect` are reserved.
  - An unreadable default config also fails the file closed.
- **pattern:** a JavaScript regex, at most 400 characters, with an optional leading `(?i)`-style flag group. It is matched against the Bash command text, both raw and normalized (below).
  - Rejected: nested repeats and repeated alternations such as `(a+)+` or `(?:a|aa)+`, backreferences, patterns that match the empty string, and patterns that match all of `ls`, `git status`, `npm test`, `cat README.md` and `pwd`.
- **action:** `block` (deny), `ask` (the engine's `approve` action: the call is refused pending a person's approval, the same as for any built-in approval gate) or `warn`.
- **reason:** 1 to 500 characters. The agent and the person see it.
- **tools:** 1 to 20 tool names. The default is `["Bash"]`. Host aliases such as `exec_command` are canonicalized through `scripts/harness-tool-names.js`.
- **Limit:** at most 200 rules per file.

### Which folders apply (scope)

Folders are resolved once per hook call, as a union, never from the tool's own `tool_input.cwd`. The starting points are:
- `THUMBGATE_PROJECT_DIR` and `CLAUDE_PROJECT_DIR`, which the host sets
- the hook payload's `cwd` and every `workspace_roots` entry
- the hook process's cwd

Every ancestor of every starting point that has a `.thumbgate` folder or ledger entries is a project scope. `~/.thumbgate/rules.json` always applies.

Because this is a union, an input the agent controls (a payload cwd that follows its `cd`, or a new `sub/.git`) can only add rules, never remove a scope a trusted signal names. The limit: on a host that sends no project dir and no workspace roots, and whose hook cwd follows the agent, `cd /tmp` leaves the project. Claude Code (`CLAUDE_PROJECT_DIR`) and Cursor (`workspace_roots`) send a signal. Other hosts are as good as the cwd they report.

### The ledger: every version the hook has seen

The ledger is `{ "version": 2, "files": { "<key>": { "<rule id>": [ <rule>, ... ] } } }`, with mode 0600. Keys:
- **Project:** `project:<realpath of the folder>`. Lookups also try the folder's logical path, so a symlinked spelling of the same folder, or a renamed folder that a trusted signal still names, finds the same entries.
- **User:** `global`.

It is written to two copies, `~/.thumbgate/authored-rules-ledger.json` and `$XDG_STATE_HOME/thumbgate/authored-rules-ledger.json` (default `~/.local/state`). Reads merge both copies. A missing copy is restored on the next call.

On each hook call, for each scope:
1. Read the file. A missing file means no rules in the file; the recorded versions still apply.
2. For each rule in the file:
   - If an identical version is recorded, nothing changes.
   - If it **tightens** a recorded version, it replaces that version. Tightening means the same pattern and reason, the same or a stronger action (warn < ask < block), and the same or more tools.
   - Otherwise it is added as a new version.
   - Each recording is appended to `~/.thumbgate/rules-audit.jsonl` with `by: "hook"`.
3. Enforce every recorded version:
   - Block versions go first, then ask versions, both ahead of the built-in gates.
   - Warn versions go after the built-in gates, so a warn rule never shadows a built-in block.
   - Within an id, the oldest version comes first, so its reason is the text shown.

**Loosening defined.** Any change that is not a tightening is a loosening. Part 1 never applies one. It only adds the new version next to the old one:

| Change in the file | Effect in part 1 |
| --- | --- |
| New id | Recorded and enforced at once |
| Stronger action, or more tools, with the same pattern and reason | Replaces the version it tightens |
| Weaker action, or fewer tools | Old version kept; new one added (both enforced) |
| Pattern changed | Old version kept; new one added (both enforced) |
| Reason changed | Old version kept, and its reason is shown first; new one added |
| Rule removed from the file | Every recorded version still enforced |

Saving is lock-free: write both copies atomically (temp file plus rename), read them back, and merge again if a concurrent hook dropped a version (up to three tries). Readers never lock, so a held or stray `.lock` folder cannot refuse every call. After three lost races, the versions apply in memory for this call and are recorded on the next one.

### Fail closed

The `authored-rules-invalid` gate is never unblockable. It refuses every tool call except Read, Glob, Grep, LS, NotebookRead, and Edit/Write/MultiEdit of the broken rules file. It fires when:
- a rules file is invalid, unreadable or a symlink
- a ledger copy is unreadable or invalid, or holds more than 1,000 versions
- a save fails (for example EACCES or ENOSPC)

The recorded versions stay enforced meanwhile. The message names the file and the error. A broken ledger has to be fixed or removed in the person's own terminal, because agents are refused.

### Self-protect

The `authored-rules-self-protect` gate is never unblockable. It is active once any rules file or ledger copy exists, and it refuses:
- A Bash command with a mutating verb (`rm`, `mv`, `cp`, `ln`, `mkdir`, `touch`, `tee`, `truncate`, `sed -i`, `find -delete`, ...) plus any token that names a `.thumbgate` folder, the state copy, the ledger or the audit log, or a glob that could match one (`.thumb*`, `authored-*`). This covers `cd ~/.thumbgate && rm ...` and `ln -sf` onto `rules.json`.
- A redirect (`>` or `>>`) onto those paths.
- Any Bash command naming the ledger or audit log, unless it is a plain read (`cat`, `jq`, `ls`, ...).
- An editor write to the ledger copies or the audit log.

Editing `rules.json` with the editor tool stays allowed, because the ledger makes hand edits tighten-only. The existing self-protect regex in `scripts/gates-engine.js` also gains the ledger and audit file names.

### Normalized matching

Before an authored pattern is tested, quotes and backslashes are stripped: `ma""ke`, `m\ake` and `make deploy-"prod"` all read as `make deploy-prod`. The raw text is still tested too.

Not covered: variable expansion (`T=prod; make deploy-$T`), aliases, `eval`, base64-decoded pipes, and a script the agent writes and then runs. A rule is a guard on the command line the agent shows, not on what the shell finally executes.

### Engine integration (`scripts/gates-engine.js`)

- `loadGatesConfig` calls `gatesForEngine({ roots })`. It puts the hard gates first and the soft gates after the harness gates, and fills `AUTHORED_HARD_GATE_IDS` so `earnedHardBlock` never downgrades them. A throw becomes the invalid gate.
- `isNeverUnblockable` covers both new gate ids and every authored hard id.
- `matchGate` dispatches the two special gates and tries the normalized command for authored gates.
- `evaluateBlockingFloor` (Cursor's timeout fallback) also refuses on authored ask rules.
- `hookAuditOptions` passes `authoredRoots` (the payload cwd and workspace roots).
- `scripts/read-only-fast-path.js` sends a call to the full check once any rules file or ledger copy exists. Cost: from then on, read-only calls take the full check. This has not been measured.

### Worked example

1. The person adds `no-deploy` (block) to `.thumbgate/rules.json`. The next `make deploy-prod` is denied with its reason. Both ledger copies record the version, and the audit log gets `rule-recorded`.
2. The agent edits the file to `warn`. The hook records a warn version, keeps the block version, and still denies.
3. The agent tries `rm ~/.thumbgate/authored-rules-*`, `ln -sf /tmp/weak.json .thumbgate/rules.json` and `node -e "require('.../authored-rules').deleteRule(...)"`. The first two are refused by self-protect. The third finds no such function.
4. The person decides the rule should go. In part 1 they remove it from `rules.json` and from both ledger copies in their own terminal. Part 2 replaces this with the browser APPROVE flow.

## Risks and accepted trade-offs

- **Same-user code outside the hook** can rewrite both ledger copies. If both are deleted, the next call records only what the file holds. Mitigated by two copies and self-protect; not solved (see the threat model).
- **No loosening path in part 1.** Retiring a rule takes a manual edit by the person until part 2. This is accepted, because it is the decided direction ("no loosening without proof of a person").
- **Self-brick.** An agent can write invalid JSON into `rules.json` and lock itself out. Editing that file stays allowed, so it can also fix it. A broken ledger needs the person.
- **A reason edit adds a version** instead of replacing one, so the first reason keeps being shown. That is safe, but noisy until part 2.
- **Fail-open paths, accepted with reasons:**
  - Authored rules do not load when `loadGatesConfig` gets an explicit `configPath` (tests and tools that evaluate a given gate file) or runs under `tenantDataScope()` (hosted multi-tenant mode, where the home folder is not the tenant's).
  - `evaluateGates` returns no decision if the whole config fails to load. That is existing behavior, and authored-rule errors are caught before it.
  - Audit writes are best effort and never block a call.
- **Duplicate ids across project and user scope** are both enforced. A union, so nothing is lost.
- **False positives of self-protect.** For example, `cp .thumbgate/rules.json /tmp` is refused.

## Alternatives

1. **Approve with a boolean in part 1** (the round-1 draft). Rejected: any same-user process can pass `true` (B1).
2. **A signed ledger with a key in the OS keychain, or a helper running as a separate user.** This would stop out-of-hook tampering, but it needs per-OS setup and a privileged install. Deferred.
3. **One ledger file keyed by the rules file's realpath** (the round-1 draft). Rejected: the symlink swap re-keyed it (B3), and deleting it reset trust (B2).
4. **Nearest `.git` as the project root.** Rejected: `mkdir sub/.git` escaped it (B4).
5. **Take the lock on every read.** Rejected: contention and a stray lock refused every call (round-1 M1).
6. **Rules inside the learned-gates file.** Rejected: agents write that file and it has no version history.

## Files

- `scripts/authored-rules.js` (new)
- `scripts/gates-engine.js`
- `scripts/read-only-fast-path.js`
- `tests/authored-rules.test.js` (new)
- `tests/package-boundary.test.js`, `tests/public-bundle-ratchet.test.js` and `tests/public-core-boundary.test.js` (shipped file count ceilings 849 to 851: one for the new script, one for a file that landed on main without a bump)
- `package.json` (ships the new script; adds the test to `test:admin-override`)
- `.changeset/authored-rules.md`
- `docs/designs/2026-12-16-authored-rules-core.md` (this doc)

## Detailed Implementation Plan

Each phase leaves the tree green. Its exit test is named.

1. **Validator and compiler** (`validateFile`, `patternProblem`, `compilePattern`). Exit: the schema test.
2. **Ledger** (two copies, merge, tighten-or-add, lock-free save with read-back, audit). Exit: the ledger tests and B2.
3. **Scope resolution and engine merge** (`gatesForEngine`, `loadGatesConfig`, `isNeverUnblockable`, floor, fast path). Exit: B4, the floor/fast-path test and `tests/gates-engine.test.js`.
4. **Special gates** (invalid, self-protect, normalized matching). Exit: B1, B3, M1, M3, M5, the malformed-file test and `tests/cursor-hook-fast-path.test.js`.
5. **Packaging** (`package.json` `files`, ratchets, changeset). Exit: `tests/package-boundary.test.js`.

## Test cases (`tests/authored-rules.test.js`, through the real hook `bin/cli.js gate-check`)

Attack tests. Each failed on the round-1 code (d00ac3578) except B1-unblock, which already passed. All pass now.

| Test | Input | Expected |
| --- | --- | --- |
| B1 library | `node -e` calls deleteRule/acceptFileChange/disableRule/editRule/apiAction with `approved:true` | still deny; none exported |
| B1 unblock | `thumbgate unblock no-deploy --ttl 1h` | still deny |
| B2 | hand-edit to warn, delete the primary ledger | still deny; `rm ~/.thumbgate/authored-rules-*`, `cd ~/.thumbgate && rm ...`, `mkdir ...lock`, `rm -r .thumb*` and `mv` of the state copy are denied |
| B3 | `rules.json` replaced by a symlink to a warn file | deny; `ln -sf` and `echo > rules.json` are denied |
| B4 | payload cwd outside the project with workspace_roots, or with CLAUDE_PROJECT_DIR; `sub/.git`; tool_input.cwd outside | deny in each case |
| M1 | a live-owner `.lock` folder | `ls` is not denied; rules still deny |
| M3 | `ma""ke`, `m\ake`, `deploy-"prod"`, single quotes | deny |
| M5 | an ask rule's reason hand-edited to "Pre-approved..." | the prompt shows the original reason; the audit log has the edit |

Core tests:
- A new rule blocks; an ask rule asks; `make test` passes.
- A warn rule never shadows the built-in `rm -rf ~` block, and reserved ids are rejected.
- ask to block replaces the old version. Changing the pattern, or emptying the file, still denies.
- A malformed file fails closed, with Read and Edit of that file allowed, and recovers once it is fixed.
- Schema rejections: unknown field, bad action, duplicate id, version, and the hanging patterns. The id `constructor` is accepted.
- An unreadable or unsaveable ledger fails closed, and a deleted copy is restored.
- A read-only `cat report.txt` meets its rule. Cursor's timeout floor refuses an ask rule, and the `exec_command` alias matches.

Round-1 findings not covered by a test, accepted above: the configPath and tenant skip, and an unreadable default gate config (which fails the file closed).
