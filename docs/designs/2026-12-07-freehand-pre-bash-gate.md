# ThumbGate gate for Freehand's `pre_bash` hook

Status: draft 3 (after one comprehension review, GO; a first adversarial review, NO-GO with three Blockers, resolved in
draft 2; and a second adversarial review, GO with four Majors, resolved here). Author: Claude (thread "Borrow Microsoft FreeHand ideas for ThumbGate"). Brief:
`docs/designs/reviews/2026-12-07-freehand-pre-bash-gate/concepts_brief.md`. A first prototype of the code existed while
draft 1 was under review; this draft changes it to match.

Glossary. "Freehand" is the open-source agent harness at github.com/microsoft/FreeHand (MIT, PyPI package
`freehand-ai`, alpha). It is not made by ThumbGate and ThumbGate is not affiliated with or endorsed by Microsoft.
"The model" is the LLM Freehand drives. "The person" is the human who installed Freehand. "The gate engine" is
`runAsync` in `scripts/gates-engine.js`, the code every ThumbGate host adapter calls to decide one tool call. "A host
adapter" is a small script that turns one host's hook payload into the Claude Code PreToolUse shape the engine reads
and turns the verdict back into that host's exit-code convention; `scripts/pax-hook-gate.js` (for Pax, Pydantic's
terminal coding agent) and `scripts/cursor-shell-gate.js` (for the Cursor editor) are the two existing ones. "Deny"
and "block" mean the same thing here: the engine's verdict `permissionDecision` is `deny` (the adapter also accepts
the older spelling `block`). Everything else the engine returns is "warn" or "allow". Out of the box the engine
denies catastrophic commands, secrets in a call, edits to ThumbGate's own files, and actions the person has put on a
"hold" (a thumbs-down the person gave in some other ThumbGate-wired agent, which becomes a rule that stops the same
action); all other findings only warn. "Hook home" is the folder holding Freehand's `config.json`: `$FREEHAND_HOME`
when set, else `~/.freehand`. "The canonical command" is what `canonicalCodexCliEntry` in `bin/cli.js` returns for a
ThumbGate subcommand: `sh -lc '<script>'`, where the script runs `$HOME/.thumbgate/runtime/node_modules/.bin/thumbgate`
by absolute path when it exists, and otherwise `npm exec --prefix $HOME/.thumbgate/runtime --yes --package
thumbgate@latest -- thumbgate <subcommand>`. `hookAgent` in `SUPPORTED_AGENTS` says whether `init` installs the shared
Claude-style hook files for an agent (`true`) or calls the agent's own `setup` function (`false`, as for Pax). "The
ceiling tests" are `tests/package-boundary.test.js` and `tests/public-bundle-ratchet.test.js`, which cap how many
files and bytes the npm package may ship. "The ship gate" is `.github/workflows/ship-gate.yml`, which tests and merges
a pull request.

## Problem

Freehand gives the model one `bash` tool, no sandbox and no approval prompt (its security page says so). Every command
the model writes runs with the person's permissions the moment it is written. Freehand's only control point is a
user-configured `pre_bash` hook that can refuse a command. ThumbGate has no adapter for it, so a Freehand user gets none
of ThumbGate's checks even though the harness leaves exactly that slot open and ThumbGate already guards Claude Code,
Cursor, Codex, Gemini and Pax the same way.

What a Freehand user gets, stated at its real size: a refusal, with the reason shown to the model, for catastrophic
commands, secrets in a command, and held actions. Freehand shows nothing from a hook that exits 0, so ThumbGate's
warnings are invisible in Freehand. Holds exist only when the person gave a thumbs-down through another
ThumbGate-wired agent on the same machine; this change adds no feedback capture to Freehand. ThumbGate's own rule for
agents is that a blocked agent may run `npx thumbgate unblock` for a non-catastrophic gate or a hold (never for a
secret, catastrophic or self-protect gate); the model in Freehand can do the same through its bash, as in every other
host, so a hold is a speed bump the model can choose to lift and the audit log records, not a lock.

## Goals and non-goals

Goals: (1) one command, `thumbgate freehand-gate`, that Freehand runs as its `pre_bash` hook and that applies the same
gate engine and denials as the other adapters; (2) `thumbgate init --agent freehand` wires it into the person's config
without disturbing anything else; (3) ordinary shell edits of the config that would remove the hook are refused, as a
best-effort guard and not a guarantee.

Non-goals: a sandbox; checking `post_bash`, `post_turn` or `on_session_start`; Freehand feedback capture or a way to
show warnings; claiming any measured effect on Freehand's benchmark scores; making any statement about Microsoft.

Threat model. The adapter stops a mistaken or over-eager model from running a catastrophic command, sending a secret,
or repeating a held action. It does not defend against a model that deliberately obfuscates a command (an interpreter,
a glob, a symlink swap) to slip past text matching, and it does not stop edits made by the person. Freehand's docs say
prompt injection from a hostile repository is a risk the harness does not remove; this adapter narrows what a steered
model can do through the engine's checks, no more.

One limit is stated outright. If `config.json` stops naming the hook, Freehand stops calling the adapter and the gate is
off; the adapter is not run in that case, so it cannot detect it, and nothing reports it. A config that stops parsing
also turns the hook off for the rest of an open session (Freehand reads it again on every event and treats a file it
cannot parse as "no hooks"), though Freehand refuses to start with such a file, so that case shows itself at the next
launch. Self-protect (below) refuses the common shell edits that would cause it, and the person's
`thumbgate doctor` is where a missing hook is reported; this change does not add that doctor check (see Accepted
trade-offs).

## Facts about Freehand's hook (read from `freehand-ai` 0.1.3, `freehand/hooks.py` and `session.py`, 2026-12-07)

- Hooks live only in the person's `config.json` under `hooks.pre_bash`: a list whose items are a command string or
  `{"command": string, "timeout_s": number}`; a lone string or object is also accepted. Default timeout 15 s, clamped
  to 1..120 s.
- The command runs through a shell in the session's working directory (a repository), inheriting Freehand's
  environment. Stdin is one JSON line: `{"event":"pre_bash","session":"<id>","cwd":"<dir>","command":"<text>"}`. The
  session id key is `session`, not `session_id`.
- A non-zero exit blocks the bash call. The reason handed to the model is stderr, else stdout, first 1000 characters.
  An exit 0 discards both.
- A timeout, or a hook that cannot start, also blocks the call. `subprocess.run(shell=True, timeout=...)` kills only
  the shell, not what it started.
- `config.json` is rewritten by Freehand itself (settings commands and screens) under an exclusive file lock on
  `config.lock` in the hook home. Freehand runs on POSIX only.

## Plan

`scripts/freehand-hook-gate.js` exports `runFreehandGate(stdinText)` and runs it when executed directly. It mirrors
`scripts/pax-hook-gate.js`, with these steps:

1. Parse stdin as JSON. Bad JSON, or JSON that is not an object: exit 2.
2. If `event` is one of `on_session_start`, `post_bash`, `post_turn` (the three Freehand documents as observational):
   exit 0 with no output, so one command can be listed under every event.
3. Otherwise the payload is treated as a `pre_bash` call, whatever its `event` says or omits. This is deliberate:
   Freehand is alpha, and a renamed event must not turn the gate off. A payload with no string `command` at all: exit 2.
4. Self-protect check (below). A match denies with exit 2.
5. Build `{tool_name: "Bash", tool_input: {command}, cwd, session_id: <payload.session>, thumbgate_host: "freehand"}` and
   call `runAsync`, raced against an in-adapter deadline of 40 s (`THUMBGATE_FREEHAND_GATE_BUDGET_MS`, 1 s to 55 s),
   shorter than the 60 s Freehand timeout `init` writes, so the adapter answers before Freehand kills its shell and no
   node child is left behind. `deny`/`block` gives exit 2 with the reason on stderr, cut to 950 characters because Freehand keeps only the first 1000 (the gate id is at the start); anything else exits 0 with any
   advisory text on stderr (discarded by Freehand, as the Problem section says).
6. Any thrown error, or the deadline: exit 2 with "ThumbGate could not check this command (...), so it was blocked. Do
   not retry it in a loop: tell the person, who can run "npx thumbgate doctor" in a terminal." The model is told to
   stop because `npx thumbgate doctor` run through the model's own bash would go through the same failing gate.
7. After a decision, record the same per-call timing the other adapters record (`recordHookTiming`, a one-line append),
   inside a try/catch that never changes the decision.

`thumbgate_host` is a label only. `scripts/secret-approve-once.js` returns "no code" whenever it is set, so a denial
never carries an approve-once code, which matters because Freehand shows the reason only to the model; a test checks this.

Self-protect. `selfProtectReason(command, env)` protects `<hook home>/config.json`, `<hook home>/config.lock` and the
hook home directory itself, and nothing else in the hook home (sessions, snapshots, skills, worktrees and hook scripts
stay free to change). The hook home is spelled `.freehand`, `$FREEHAND_HOME`, `${FREEHAND_HOME}`, or the resolved path
in the hook's own `FREEHAND_HOME` (the hook inherits Freehand's environment, so the adapter can see the real value).
A relative `.freehand` is not the hook home: it is a project's own skills folder, so only `~/.freehand`,
`$HOME/.freehand`, an absolute path ending in `/.freehand`, and the `FREEHAND_HOME` spellings count.
The command is split into segments at `;`, `&&`, `||`, `|`, a single `&` and newlines (after the redirect spellings
`&>`, `>|` and `2>&1` are rewritten), and each segment is judged on its own, so `rm -rf build && cat
~/.freehand/config.json` is not refused. Leading grouping characters, `then`/`do`, a backslash, `VAR=value` prefixes and
wrapper verbs with their options (`env`, `time`, `nohup`, `nice`, `xargs`, `sudo -u user`, `timeout`) are stripped
before the verb is read, and the text of a `bash -c`, `sh -c` or `zsh -c` argument is judged the same way, three levels
deep. A segment is refused when it writes to a protected path: a redirect (`>`, `>>`, `1>`, `&>`, `>|`) aimed at it;
`rm`, `unlink`, `rmdir`, `shred`, `truncate`, `mv` with it or the home directory as any argument; `tee` or `sponge` naming
it; `dd` with `of=` naming it; `cp`, `ln`, `install` with it as the last argument (the destination); `sed -i` or `perl -i`
on it; `chmod 000` on it; `find ... -delete` or `-exec` under the home. A `cd` or `pushd` into the hook home earlier in
the command makes a bare `config.json` in a later segment count, until a later `cd` goes elsewhere. Reads (`cat`, `jq`,
`dd if=`, `cp` with the config as the source) pass. Refusal text is under 400 characters. `tests/freehand-hook-gate.test.js`
holds the full list of refused and allowed forms as a regression list.

Limits of self-protect, plainly: an interpreter (`python -c`), a glob (`config.*`), a variable that splices a path,
`cp -t`, `awk -i inplace`, `ed`, `git -C`, a symlink swap, a relative `.freehand` reached after an unrelated `cd`, or an
edit by another program can still change the file. The goal is the ordinary mistake, not an attacker.

`init`. `setupFreehand()` in `bin/cli.js`, registered as `freehand` in `SUPPORTED_AGENTS` (`hookAgent: false`) and in
the detected-agent list (found when `freehand` is on PATH or the hook home exists). Steps: resolve `config.json` through
any symlink (so a dotfile manager's link is kept); read it (a missing file starts as `{}`); refuse, exit code 1 and write
nothing, when it is not valid JSON, not an object, or has a `hooks` value that is not an object. Normalise
`hooks.pre_bash` to a list. If an item mentions both `thumbgate` and `freehand-gate`, it is the ThumbGate hook: when its
`timeout_s` is 45 or more (above the adapter's own 40 s deadline), do nothing; otherwise (a bare string, or no or a short timeout) rewrite that one item as an
object with `timeout_s: 60`, keeping its command. If none, append `{"command": "<canonical command, shell-quoted>",
"timeout_s": 60}`. Every other key and hook is kept. Write to a temp file in the same folder with the original mode (a
new file gets 0600) and rename it over the config; remove the temp file when the write fails. `init` does not take
Freehand's `config.lock`: Node has no `flock`, so a Freehand write landing in the few milliseconds between `init`'s read
and rename can be lost; Freehand and `init` are not normally writing at once, and the README tells the person to run
`init` with Freehand closed. The 60 s timeout covers a cold `npm exec` start; it is argued under Alternatives.

Supply chain. The hook runs inside the repository Freehand works in, but the canonical command runs the runtime by
absolute path under `$HOME/.thumbgate/runtime`, and its fallback is `npm exec --prefix $HOME/.thumbgate/runtime`. Checked
2026-12-07: with `--prefix`, npm does not read a `.npmrc` planted in the current folder (`npm config get registry` in a
folder holding `registry=http://evil.invalid/` printed that URL without `--prefix` and the real registry with it), and
the absolute path cannot be shadowed by a `node_modules/.bin` in the repository. The exposure to whatever
`thumbgate@latest` the registry serves, and to a network call on a cold start, is the same one the Claude Code, Codex and
Pax hooks already carry.

CLI. `thumbgate freehand-gate` in `bin/cli.js` reads stdin, calls `runFreehandGate`, writes stderr and exits with the
code. It is listed in the help text and in `scripts/cli-schema.js`.

## Alternatives considered

- Reuse `pax-gate` for Freehand: the payload shapes differ (`tool_name` and `args` against `command`, `session_id`
  against `session`), and a shared command would have to guess the host; two small adapters each name their own
  self-protect target. The verdict mapping is duplicated (about 12 lines); if the engine's verdict shape changes, both
  adapters and their tests change.
- A generic "shell hook" adapter for any host: right idea later, but each host's block convention and config home
  differ. Not in this change.
- Project-level hook file: Freehand reads hooks only from the user config, so there is none to write.
- Fail open instead of closed on a gate error or timeout: rejected. Freehand already blocks when the hook times out, and a
  gate that allows when it cannot decide is the failure ThumbGate's other adapters avoid. The price is that a broken
  install (no network on a cold start, `npx` missing) refuses every bash command until fixed; the person's recovery is
  to delete the hook entry or run `npx thumbgate doctor`, and the refusal text tells the model to stop and say so.
- A Cursor-style budget with a "blocking floor" in a second process: Cursor's version exists because commits waited on the
  full check in 4 Dec field reports. It is large, and nothing yet shows Freehand has the same problem. Not in this
  change; the in-adapter 40 s deadline only prevents a hang from outliving Freehand's timeout. If field reports show slow
  calls, add the floor then.
- Timeout value: 60 s rather than 20 s. A cold `npm exec` has to fetch and unpack the package; the timeout is a ceiling
  paid only on a cold start, since the runtime directory is warm after the first call. No latency was measured here, so
  the number is a ceiling chosen for safety, not a measured one; the adapter's own deadline is what bounds a hang.
- Absolute-path-only command, no `npm exec` fallback: rejected, because a fresh machine has no runtime directory until
  something installs it, and `init` runs before any other ThumbGate hook may have.
- Skipping self-protect: the model's bash can delete the hook in one command and the gate is off for every later
  session; a deny on those few commands is cheap.
- Making `config.json` read-only (`chmod 444`) in `init`: it would stop Freehand's own settings writes, and the model's
  `chmod`, `rm` or `mv` of the file would still work, so it adds friction for the person and little against the model.
  Not adopted.

## Accepted trade-offs

- No latency numbers, and no second-process floor (above).
- The gate is off if the config loses the hook or stops parsing; no config-health check in this change. Follow-up: a
  `thumbgate doctor` line for Freehand.
- No real Freehand binary in CI. The tests feed the documented payload to the adapter. The prototype was checked by hand
  only against the contract read from the source; a pinned-version contract test against the real `freehand-ai`
  (offline, Python) is a follow-up, and the README says what version the contract was read from.
- `init` does not take Freehand's `config.lock` (described above).
- `init` re-serialises the config with two-space indentation, which can change the file's formatting but not its content.
- Self-protect is best-effort (above).

## Files

Edited or added by this change, by exact path:

- `scripts/freehand-hook-gate.js` (new)
- `bin/cli.js` (subcommand, `setupFreehand`, `freehandHome`, `shellQuote`, supported and detected agent lists, help text)
- `scripts/cli-schema.js` (command entry)
- `package.json` (`files` entry, `test:freehand-hook-gate` script, wired into `test`)
- `tests/freehand-hook-gate.test.js` (new)
- `tests/package-boundary.test.js` (file-count and unpacked-size ceilings, with their dated comments)
- `tests/public-bundle-ratchet.test.js` (file-count ceiling, with its dated comment)
- `tests/public-core-boundary.test.js` (file-count ceiling, with its dated comment)
- `adapters/freehand/README.md` (new)
- `adapters/README.md` (one list line)
- `.changeset/freehand-pre-bash-gate.md` (new)
- `docs/designs/2026-12-07-freehand-pre-bash-gate.md` and `docs/designs/reviews/2026-12-07-freehand-pre-bash-gate/*`

## Detailed Implementation Plan

1. `scripts/freehand-hook-gate.js`: constants (`EXIT_ALLOW`, `EXIT_BLOCK`, `OBSERVATIONAL_EVENTS`, the 40 s default
   budget), `verdictToFreehand`, `failClosed`, the self-protect helpers (`buildPatterns`, `segmentMutatesConfig`,
   `selfProtectReason`), `freehandPayloadToPreToolUse`, `runFreehandGate`, `main`. Nothing is imported from the Pax file.
2. `bin/cli.js`: `case 'freehand-gate'` beside `pax-gate`; `freehand` in `SUPPORTED_AGENTS`; the detected-agent row; the
   help line; `freehandHome`, `shellQuote` and `setupFreehand` as above.
3. `scripts/cli-schema.js`: `{ name: 'freehand-gate', description, group: 'gates', flags: [] }`.
4. `package.json`: `files`, the test script, the `test` chain entry after `test:pax-hook-gate`.
5. `tests/freehand-hook-gate.test.js` (Node's test runner; each test uses a temp folder as `HOME`,
   `THUMBGATE_STATE_DIR`, `THUMBGATE_FEEDBACK_DIR` and `FREEHAND_HOME`): payload mapping with `session` as the session id;
   deny and exit 0 verdict mapping; catastrophic command, secret-bearing command and an ordinary command; the three
   observational events exit 0; an unknown event with a command is gated and without one exits 2; no `event` field is
   still gated; bad JSON, a non-object and a missing command exit 2; the fail-closed text tells the model to tell the
   person; a denial carries no approve-once code; the `freehand-gate` CLI subcommand agrees; `init` keeps other keys and
   hooks, adds one entry with `timeout_s` 60, keeps a 0600 mode, is idempotent, leaves no temp file; `init` creates a
   missing config, leaves invalid JSON and a non-object `hooks` untouched with exit code 1, raises a short timeout on an
   existing ThumbGate entry without adding a second, leaves a long-enough one byte for byte, and writes through a
   symlinked config; self-protect: the refusals and the allowed cases listed above, including relative paths after `cd`,
   a custom `FREEHAND_HOME`, `config.lock`, copying the config out, `chmod` on a hook script, and `rm` inside `sessions`
   and `worktrees`.
6. Ceilings: run the two ceiling tests, raise each by the real number of newly shipped files, with the dated comment.
7. `adapters/freehand/README.md` (set-up, manual JSON, remove, limits, the "not affiliated" line, alpha status, the
   version the contract was read from) and one line in `adapters/README.md`. `.changeset/freehand-pre-bash-gate.md`: patch.
8. Run: `node --test tests/freehand-hook-gate.test.js`, `node --test tests/package-boundary.test.js
   tests/public-bundle-ratchet.test.js tests/cli-schema.test.js`, `npm run test:shipped-js-syntax`,
   `node scripts/design-review-gate.js verify docs/designs/2026-12-07-freehand-pre-bash-gate.md`, then the ship gate.

Rollback: delete the one `pre_bash` entry from `config.json` in an editor. The adapter keeps no state beyond the shared
timing log, which is harmless.

<!-- design-review
verdict: GO
doc_sha256: 5cd3528e3b3117bd67c5d2dd7b8f3a12d461cf96f1310066868d43cfef91f298
author_run: session_01XTbxEXTkB7YMGHQgUYehfX
stamped_at: 2026-12-07T20:39:55Z
egm_commit: d306fb1fe813115d2ee5da11abb3fc949f4962ee
review comprehension: docs/designs/reviews/2026-12-07-freehand-pre-bash-gate/comprehension.md
report_sha256 comprehension: 942265784fcdcea23d2146fc1150458816a5d3bb3bdd1f9cd9de68b726cee30f
review adversarial: docs/designs/reviews/2026-12-07-freehand-pre-bash-gate/adversarial.md
report_sha256 adversarial: c3d18374c1eb1a0861e78993fd8e07b85853be97d6799baceaeabc93da2c7d5f
review readiness: docs/designs/reviews/2026-12-07-freehand-pre-bash-gate/readiness.md
report_sha256 readiness: 1fa5ca01bd20a747df5c9129bcca6eba3d905d7a3fbd7c4a26c1343922d5243b
-->
