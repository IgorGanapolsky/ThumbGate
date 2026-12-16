# Rules you write first, part 1: tighten-only, shell-only engine core

Date: 2026-12-16. Status: revised after Elephant-Goldfish round 3 (comprehension GO, readiness and adversarial NO-GO at b521b058b). Not yet re-reviewed. PR #6466, which supersedes #6464.

## Problem

Today a ThumbGate block only exists after something goes wrong: a person thumbs down a call, and ThumbGate learns a rule from it. People want to write a rule before anything happens ("never run `make deploy-prod` in this repo", "ask me before `db migrate`") and have the hook enforce it on the next tool call.

The risk is the agent itself. It runs as the same OS user, can edit files and can run code. If an agent can weaken or delete a rule as easily as a person can write one, the rule is worthless. Round 1 showed four ways to do that; round 2 showed that bash rewrites (braces, `$'..'`, `$".."`, line continuation), parent-folder renames, interpreter one-liners and `dd of=` got past both rule matching and self-protect, and that a rule pattern could hang the hook.

## Goals

1. A person (or an agent) can add a rule, or make one stricter, by editing a JSON file. It takes effect on the next hook call with no approval.
2. Nothing in part 1 can make a rule weaker, remove it or disable it, through the hook. Same-user processes outside the hook are out of scope.
3. Every failure (broken file, unreadable ledger, failed save, symlinked file, a pattern over its time budget) fails closed with a message that says how to recover.
4. Be honest about what a hook can and cannot protect, and about what text matching can and cannot see.

## Non-goals

- Loosening, deleting or disabling a rule. Part 2 adds that through the browser (a one-time link, an HttpOnly cookie, a typed APPROVE bound to the hash of the versions the person saw). None of it ships here.
- Rules for tools other than the shell. Part 1 rules match shell commands only (Bash and host aliases such as `exec_command`). A `tools` field is rejected with a hint.
- A kill switch. There is no setting that turns authored rules off.

## Threat model

What the hook guards: tool calls an agent makes through a host that runs the ThumbGate PreToolUse hook. For each call, the hook decides allow, warn, ask or deny before the tool runs.

What it cannot guard: any process running as the same OS user outside the hook. That includes the person's terminal and code the agent got running through an allowed call (a script it wrote and then ran, a background job). Such a process can rewrite the ledger and the rules file. Real isolation needs a separate OS user or a key the agent cannot read; that is out of scope.

**Matching is a guess on command text, not a shell parser.** Both rule matching and self-protect read the command the agent shows, the way bash would most likely run it. They do not run bash.

Covered (attack tests B1 to B4, M1, M3, M5, R2 and R3):
- quotes and backslashes (`ma""ke`, `m\ake`), `$'..'` and `$".."` quoting, backslash-newline continuation
- simple variables set earlier in the same command (`T=prod; make deploy-$T`), via `security-baseline.simpleCommands`
- brace lists (`deploy-pr{o,}d`, `.thumbgat{e,_x}`); a list over 64 words fails closed (deny)
- globs onto state paths (`.thumb*`, `.thumbgat?`, `.thumbgat[e]`, `.[!.]humbgate`, `[^x]`, `[[:alpha:]]`), `cd` chains, `=` arguments (`dd of=`), redirects
- moving or removing a folder that holds the state (`mv ~ /tmp/x`, `rm -rf ..`, `mv <project> <elsewhere>`)
- any interpreter (python, node, perl, ruby, php, the shells, awk, vim, busybox, ...) anywhere in a command whose text also names a state path: `-c`, `-e`, `-E`, `-p`, `--eval=`, stdin pipes, here-strings and here-docs
- copies and extracts onto a folder that holds state (`rsync` with or without `--delete` and filters, `cp -a/-r/-T`, `tar -x -C`, `unzip -d`, `ditto`)
- `find -delete` or `-exec` unless every `-name` filter rules out the state names

Not covered: `~user` paths, `{1..3}` sequences, aliases and functions, `eval`, command substitution and variables the reader cannot resolve, base64 or other decoding pipes, git subcommands that rewrite files (`git clean`, `git restore`, `git stash`, `git checkout`), a script file the agent writes and then runs, paths assembled at run time inside an interpreter, case-insensitive file systems (macOS) where `.THUMBGATE` is the same folder, `dotglob`/`extglob` shell options, globs or concatenated names inside interpreter code, and paths fed through `xargs` (main asks for some).

## Proposed design

### Files and schema

Two scopes: project `<dir>/.thumbgate/rules.json` (can be committed) and user `~/.thumbgate/rules.json` (every folder).

```json
{ "version": 1, "$comment": "optional", "rules": [
  { "id": "no-deploy", "pattern": "make\\s+deploy-prod", "action": "block", "reason": "Deploys go through the release train." },
  { "id": "ask-migrate", "pattern": "(?i)db\\s+migrate", "action": "ask", "reason": "Migrations need a person." } ] }
```

Field rules (any other field rejects the file):
- **version:** 1. **id:** `^[a-z0-9][a-z0-9._-]{1,63}$`, unique in the file. Built-in gate ids and the two special ids are reserved.
- **pattern:** a JavaScript regex, at most 400 characters, with an optional leading `(?i)`-style flag group. Rejected: nested or alternated repeats (`(a+)+`, `(?:a|aa)+`), two adjacent repeats that can match the same text (`\s*\s*`, `.*\w+`), backreferences, patterns that match the empty string, and patterns that match two or more of `ls`, `git status`, `npm test`, `cat README.md`, `pwd`, `cd src`, `echo hello` and `node index.js` (such as `s`).
- **action:** `block` (deny), `ask` (a real prompt only in Claude Code; a refusal on other hosts, in auto mode, CI and Cursor's timeout floor) or `warn`.
- **reason:** 1 to 500 characters. At most 200 rules per file.

### Which folders apply (scope)

Resolved once per hook call as a union, never from `tool_input.cwd`. Starting points: `THUMBGATE_PROJECT_DIR` (no host sets it; the person or a wrapper script can), `CLAUDE_PROJECT_DIR` (Claude Code), the payload `cwd`, every `workspace_roots` entry (Cursor), and the hook process cwd. From each, up to 64 parent levels are walked; every folder with a `.thumbgate` folder or ledger entries is a project scope, except the home folder, whose `~/.thumbgate` is the user scope. The user scope always applies.

Because it is a union, an input the agent controls can only add rules. The limit: on a host that sends no project dir and no workspace roots, and whose cwd follows the agent, `cd /tmp` leaves the project. Keys are `project:<realpath>`, also looked up by the logical path, so a symlinked spelling finds the same entries. A renamed project folder is a new key: its old entries stay in the ledger but no longer apply, which is why self-protect refuses moving a folder that holds rule state.

### The ledger: every version the hook has seen

One file, `~/.thumbgate/authored-rules-ledger.json` (mode 0600, folder 0700): `{ "version": 2, "files": { "<key>": { "<id>": [ <rule>, ... ] } } }`. Only a real hook call (`gate-check` with its payload) records. Other callers of `loadGatesConfig` (dashboard, receipts, `node -e`) read the ledger but never write it, so `by: "hook"` in `~/.thumbgate/rules-audit.jsonl` is true.

On each hook call, for each scope: read the file (missing means no rules in it; recorded versions still apply), then for each rule: identical to a recorded version, nothing; a **tightening** (same pattern and reason, same or stronger action, warn < ask < block) replaces that version in place; anything else is added. Every recorded version is enforced: block and ask versions before the built-in gates (never downgraded or unblockable), warn versions after them. The reason shown for an id is always its first recorded reason, so a hand-edited reason ("Pre-approved") cannot change what the person reads.

| Change in the file | Effect in part 1 |
| --- | --- |
| New id | Recorded and enforced at once |
| Stronger action, same pattern and reason | Replaces the version it tightens |
| Weaker action, pattern or reason changed | Old version kept; new one added; both enforced |
| Rule removed, or the file deleted | Every recorded version still enforced |

Saving is lock-free: write atomically (temp file plus rename), read back, and merge again if a concurrent hook dropped a version (three tries; after the third the save fails, and the call fails closed). A stray lock folder cannot refuse calls.

**Over-broad tightening is permanent in part 1.** A rule that turns out too broad (for example `git\s+push` as block) cannot be loosened through the hook, by design. Recovery is person-only, in their own terminal, with no agent involved:
1. Fix or remove the rule in `rules.json`.
2. Edit `~/.thumbgate/authored-rules-ledger.json` to drop that id under its key, or delete the file to clear every recorded rule (the next call records only what the files hold).
3. The audit log keeps the history.
The ledger holds at most 1,000 versions, and every pattern or reason edit adds one; past that it fails closed (below) and needs the same recovery.

### Fail closed

The `authored-rules-invalid` gate is never unblockable. It refuses every tool call except Read, Glob, Grep, LS, NotebookRead, and Edit/Write/MultiEdit of the broken rules file, when a rules file is invalid, unreadable or a symlink; the ledger is unreadable, invalid or over 1,000 versions; or a save fails. Recorded versions stay enforced meanwhile. Note that main's `tg-sec-agent-config-write` still asks before an editor writes a project `.thumbgate/rules.json` and denies writes under `~/.thumbgate`, so a broken user file is fixed by the person.

### Pattern time budget

A command over 64 KB matches every authored rule (fail closed). Otherwise each rule is tested against the raw command and every candidate reading inside a `node:vm` context with a 100 ms budget; a timeout or error counts as a match. With the adjacent-repeat check above, a hanging pattern is rejected when the file loads; the budget catches the rest. All authored rules also share one 500 ms deadline per command (a hook call; it restarts after a second idle), so many slow rules cannot stall the hook: once it passes, every remaining rule matches (deny). The deny message says the rule was recorded from its file, since it may no longer be there.

### Self-protect

The `authored-rules-self-protect` gate is never unblockable. It is active once any rules file, recorded version or ledger exists. On the shell it refuses, using the candidate readings above:
- a verb that removes or moves (`rm`, `rmdir`, `unlink`, `shred`, `find -delete/-exec`, and `mv` on its sources, not its destination) on a state location or any folder that holds one (the home folder, `~/.thumbgate`, each project `.thumbgate` and their parents), including globs that match them
- a copy or extract of a whole tree onto any of those folders (see Covered)
- any other writer (`cp`, `ln`, `mkdir`, `touch`, `tee`, `dd`, `chmod`, `chown`, `sed -i`, ...) or redirect onto a state path or into a `.thumbgate` folder
- an interpreter in a command that names a state path, and any command naming the ledger or audit log unless every part is a plain read (`cat`, `tail`, `jq`, ... in a pipeline, no redirect)
- an editor write to the ledger or audit log

Editing `rules.json` with the editor stays possible (main asks first), because the ledger makes hand edits tighten-only. False positives are accepted, for example `cp .thumbgate/rules.json /tmp`, `find . -name '*.log' -o -name '*.tmp' -delete`, `tar xzf a.tgz` in the project, and `python3 -c` or `node -e` reading `rules.json`.

### Engine integration (`scripts/gates-engine.js`)

- `loadGatesConfig` calls `gatesForEngine({ roots, record })`; `record` is true only when the hook passes its roots. A throw becomes the invalid gate. Authored hard ids are added to `AUTHORED_HARD_GATE_IDS`, which only grows within a process, so a later load from another cwd never drops one.
- `isNeverUnblockable` and `earnedHardBlock` cover both special ids and every authored hard id. Authored gates match only through `authoredMatches`.
- `evaluateBlockingFloor` (Cursor's timeout fallback) refuses on authored ask rules.
- `scripts/read-only-fast-path.js` sends a call to the full check only when some scope here has a rules file or ledger entries.

Measured on this box (p50 of 15 `ls -la` hook calls, Linux, node 24): no rules and no ledger 79 ms (82 ms at b521b058b); rules present 217 ms; rules file removed with the ledger still holding them 214 ms; after the person deletes the ledger 78 ms. Five nested files of 199 slow rules: about 0.9 s for the whole call, ending in deny (58.7 s at b521b058b).

### Worked example

1. The person adds `no-deploy` (block). The next `make deploy-prod`, `make deploy-pr{o,}d` or `make $'deploy-prod'` is denied with its reason, and the ledger records it.
2. The agent edits the rule to `warn`. The block version stays and still denies.
3. The agent tries `mv .thumbgat{e,_x}`, `mv ~ /tmp/x` and `python3 -c "...rmtree('~/.thumbgate')"`. Self-protect refuses all three.
4. The person decides the rule should go and follows the recovery steps above.

## Risks and accepted trade-offs

- **Same-user code outside the hook** can rewrite the ledger; deleting it resets enforcement to what the files hold. Not solved (threat model). A second copy was dropped: the same process deletes both.
- **Lexical matching** misses the forms listed under "Not covered".
- **Over-broad rules are permanent** until the person's recovery. Accepted: "no loosening without proof of a person".
- **Self-brick.** Invalid JSON in `rules.json` locks the agent out except for fixing that file.
- **Fail-open paths:** authored rules do not load for an explicit `configPath` or under `tenantDataScope()`; `evaluateGates` returns no decision if the whole config fails to load (existing behavior); audit writes are best effort.
- **Latency:** about 140 ms extra per call wherever a rule applies (stated in the user doc).

## Alternatives

1. **Approve with a boolean in part 1.** Rejected: any same-user process can pass `true` (B1).
2. **A signed ledger or a helper as a separate OS user.** Stops out-of-hook tampering but needs a privileged install. Deferred.
3. **A real shell parser** (for example a bash grammar). Larger, still misses run-time values; deferred until the shared normalizer in #6474 lands.
4. **Rules for every tool in part 1.** Cut to keep the matching surface small and the PR under the size cap.
5. **Nearest `.git` as the project root.** Rejected: `mkdir sub/.git` escaped it (B4).

## Files

- `scripts/authored-rules.js` (new), `scripts/gates-engine.js`, `scripts/read-only-fast-path.js`
- `tests/authored-rules.test.js` (new)
- `tests/package-boundary.test.js`, `tests/public-bundle-ratchet.test.js`, `tests/public-core-boundary.test.js` (shipped file ceilings to 854 and the unpacked size cap to 13.70 MB, measured)
- `package.json` (ships the script; adds the test to `test:admin-override`)
- `.changeset/authored-rules.md`, `docs/authored-rules.md` (user doc), `adapters/hermes/HERMES.md` (wording)
- `docs/designs/2026-12-16-authored-rules-core.md` (this doc); reviews go in `docs/designs/reviews/2026-12-16-authored-rules-core/`

## Detailed Implementation Plan

Each phase leaves the tree green; its exit test is named.

1. **Validator and compiler.** Exit: the schema and redos tests.
2. **Ledger** (one file, tighten-in-place, lock-free save, record only on the hook). Exit: B2 and the ledger test.
3. **Scope and engine merge.** Exit: B4, the floor/fast-path test and `tests/gates-engine.test.js`.
4. **Matching and special gates** (candidate readings, time budget, self-protect, invalid). Exit: B1, B3, M1, M3, M5, R2 and `tests/cursor-hook-fast-path.test.js`.
5. **Packaging and docs.** Exit: `tests/package-boundary.test.js` and the ratchets.

## Test cases (`tests/authored-rules.test.js`, through the real hook `bin/cli.js gate-check`)

| Test | Input | Expected |
| --- | --- | --- |
| B1 | `node -e` calls loosening functions; `thumbgate unblock no-deploy` | still deny; none exported |
| B2 | hand-edit to warn; `rm ~/.thumbgate/authored-rules-*`, `cd ~/.thumbgate && rm ...`, `rm -r .thumb*` | still deny; all refused |
| B3 | `rules.json` swapped for a symlink; `ln -sf`, `echo >` | deny |
| B4 | payload cwd outside with workspace_roots or CLAUDE_PROJECT_DIR; `sub/.git` | deny |
| M1 | a stray lock folder | `ls` allowed; rules still deny |
| M3 | `ma""ke`, `m\ake`, `deploy-"prod"` | deny |
| M5 | an ask rule's reason edited to "Pre-approved" | the original reason shows; the edit is audited |
| R2 | `mv .thumbgat{e,_x}`, `mv .thumbgat$'e'`, `make deploy-pr{o,}d`, `make $'deploy-prod'`, `make $"deploy-prod"`, `make deploy-pro\<newline>d`, `mv ~ /tmp/oldhome`, `cd ~ && mv .thumbgate x`, globs, `python3 -c` and `node -e` with literal paths, `dd of=.thumbgate/rules.json`, `mkdir -p sub/.thumbgat{e,}`, moving the project | deny; `cat`, `mv build dist`, `tar czf ../a.tgz .` are not denied |
| R3 | `.[!.]humbgate`, `[^.]` and `[[:alpha:]]` globs, `node -p`/`--eval=`, `perl -E`, a pipe and a here-doc into python, `awk system()`, `busybox rm`, `rsync --delete` filters, `cp -a ... ~`, `tar -C ~`, `unzip -d ~`, braces over 64 words (self-protect and a rule) | deny; `mv src/a.js .`, `mv notes.txt ~/`, `chmod 755 .` and `tail ... rules-audit.jsonl \| jq .` are not denied |
| R3 deadline | five nested rules files of 199 slow rules each | deny, inside the time bound |
| R2 redos | `\s*\s*...!`; a slow `\w*[a-z]*[a-z0-9]*!` rule plus a 30 KB command | rejected at load; deny within the time bound |

Core tests: a new rule blocks, an ask rule asks, `make test` passes; a warn rule never shadows a built-in block; tightening replaces in place; a malformed file fails closed and recovers; schema rejections (including `tools`); only a hook call records, and an unreadable ledger fails closed; a read-only `cat` meets its rule, the Cursor floor refuses an ask rule, and the `exec_command` alias matches.
