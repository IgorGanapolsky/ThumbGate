---
review: adversarial
reviewer: egm-design
doc: docs/designs/2026-12-07-freehand-pre-bash-gate.md
doc_sha256: 606fa1576f4c9045769fa2a410873a2ef309d10c25e6c265528414c315341eae
reviewer_run: a3ec38961efb1851a
verdict: GO
blockers: 0
---

Two rounds, each by a new reviewer with no memory of the other.

## Round 1 (run a451343866827bab5, draft 1, doc hash 48ddf9484fa1fcd94dd5368deb46bbc417688a4f8c97564dea845e84610af553): NO-GO, 3 Blockers

- B1. Goal 3 ("the model cannot remove the hook with an ordinary shell edit") failed on ordinary commands (`cd ~/.freehand &&
  echo '{}' > config.json`, a custom `FREEHAND_HOME`, `ln -s`, `awk -i inplace`), and a corrupted config turns the gate off
  (Freehand reads an unparsable config as `{}`), which the doc did not say. Resolved in draft 2: Goal 3 is best-effort, the
  matcher resolves the real `FREEHAND_HOME` and tracks `cd`, and the config-loss limit is stated in the threat model.
- B2. Any event name other than `pre_bash` failed open. Resolved: only the three documented observational events exit 0; any
  other event with a command is gated; no command fails closed. Tests added.
- B3. The hook runs in a repository-controlled folder with an `npx` command, so a hostile repository could replace the gate.
  Resolved with evidence: the canonical command runs `$HOME/.thumbgate/runtime/.../thumbgate` by absolute path, and its
  fallback is `npm exec --prefix $HOME/.thumbgate/runtime`; checked that with `--prefix` a `.npmrc` planted in the current
  folder is not read (without it the planted registry was used).
- Majors M1 to M7 (unargued fail-closed and 60 s, no alternatives; the `init` read-modify-write race with Freehand's lock and
  symlinked configs; idempotency overclaim; self-protect false positives; overclaimed value; `session` versus `session_id`;
  design-before-code and verification gaps) were addressed in draft 2 by the Plan, Alternatives, Accepted trade-offs and `init`
  text, an in-adapter 40 s deadline, `session` mapped as the session id, narrower protected paths, and a timeout upgrade path.

## Round 2 (run a3ec38961efb1851a, draft 2, doc hash 606fa1576f4c9045769fa2a410873a2ef309d10c25e6c265528414c315341eae): GO, 0 Blockers

The reviewer checked the contract claims against `hooks.py` and `session.py` and confirmed the stdin keys, timeout handling,
reason capture, fail-closed timeout, `config.lock` flock, and that hooks are re-read on every event. It traced the matcher by
hand (it had no shell). Findings and how draft 3 resolves them:

- Major 1: self-protect missed ordinary forms (`sleep 0 & rm ...`, `(cd ~/.freehand && rm config.json)`, `env`/`time`/`nohup`/
  `xargs`/`sudo -u x` wrappers, `\rm`, `then rm`, `bash -c "..."`, `find -delete`, `&>`/`1>`/`>|` redirects, `chmod 000`,
  `sponge`). Resolved: the matcher splits on a single `&`, strips grouping, `then`/`do`, wrappers with options and a backslash,
  recurses into `sh -c`/`bash -c` strings, and covers those verbs and redirects; every listed form is in the new regression test.
  Still-uncovered forms (`cp -t`, `awk -i inplace`, `ed`, `git -C`, globs, interpreters, symlink swaps) are named in the limits.
- Major 2: false positives from an unanchored `.freehand` (a project's own `.freehand` folder), `dd if=` read, and a stale `cd`.
  Resolved: only `~`, `$HOME`, absolute and `FREEHAND_HOME` spellings count; `dd` is read by key (`of=`); a later `cd` elsewhere
  clears the `cd` state. Tests added for each.
- Major 3: the model can lift a hold with `npx thumbgate unblock`. Resolved by stating it: this is ThumbGate's documented rule
  for every host, secret, catastrophic and self-protect gates are never unblocked, and a hold in Freehand is a speed bump the
  audit log records, not a lock (Problem section). No behaviour change.
- Major 4: "unparsable config turns the gate off" overstated (Freehand refuses to start with such a file, so it shows at the next
  launch) and removal of the entry is undetectable. Resolved in the threat model text; the `doctor` check stays a named follow-up.
- Nits: timeout arithmetic (30 to 39 s is below the 40 s deadline; `init` now requires 45 s or more); engine reason cut to
  950 characters with the gate id first; one unsourced claim (Freehand's security page, now cited in the brief and README);
  a `chmod 444` alternative (considered and rejected in Alternatives); `JSON.parse(...) || {}` accepting `null`/`false`/`0`
  (fixed: refused with exit 1, tested); a relative or `~` `FREEHAND_HOME` (not checked against Freehand's `auth.home()`;
  left as is, noted for the follow-up).

Verdict: GO
