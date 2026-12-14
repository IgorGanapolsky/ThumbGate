# ThumbGate Session Review — Phase 1 — v1.0.0

Version 1.0.0. This is the first version of this document, so it is MAJOR: it records a new
capability rather than correcting an earlier statement. Bumps after this are MINOR for a new
section or new evidence and PATCH for a correction, a fixed number or a re-grade, and the bump and
its reason are named in the appended section.

## What Phase 1 is

The plan's Phase 1 is a session-end background review that reads the person's own evidence and
writes pending proposals only. There is no path from a proposal to an applied rule in this phase.

The review already existed in this repository as `scripts/session-review.js`, which wrote
`.thumbgate/pending-review.json` and could promote its skill proposals with `--apply`. Phase 1
extends that file and that pending file rather than adding a second proposal store, and it removes
the apply path: the module now imports no gate or skill writer, and `--apply` is refused with exit
code 2.

## What it reads

Each source is best-effort. A missing store is "no evidence", never a crash.

| Source | What it contributes |
| --- | --- |
| `feedback-log.jsonl` | thumbs-downs, the command each is about, and the correction the person recorded in `whatToChange` |
| `audit-trail.jsonl` | gate overrides a person made (`cli`, `break-glass`, `api`; not `satisfy_gate` over MCP, which the agent produces itself) |
| `~/.claude/projects/**/*.jsonl` (or `THUMBGATE_TRANSCRIPTS_DIR`) | the person's corrections, and a failed tool call followed by the different call that worked |
| `auto-promoted-gates.json` | the rules already in force, so a proposal that is already a rule is never written |

## What it proposes, and on what evidence

Four signals, each with the observation, the evidence line and timestamp, the proposed change, a
confidence and the acceptance check a later phase must pass:

1. `repeated-dead-end` — the same command thumbed down `REPEAT_MIN` (2) or more times inside the
   14-day window and no rule in force about it. Proposes a warn rule, with the pattern drafted by
   `scripts/lesson-to-check.js` `draftPattern()` so a later adoption adds exactly the gate that
   backtest was built for.
2. `correction` — a thumbs-down that records `whatToChange`, or a correction line in a session
   transcript ("no, that is wrong…"). Proposes a lesson in the person's own words.
3. `non-trivial-recovery` — in a transcript, a tool call that errored and the different call that
   then succeeded. Proposes a lesson naming both calls.
4. `high-override` — a hand-made rule a person overrode twice or more. `scripts/self-improve.js`
   never changes a hand-made gate, so this is the one rule class nothing proposed to loosen before.

A proposal is dropped when a gate already covers its subject, when a skill already contains the
lesson, or when it is already pending. That last case refreshes the waiting entry instead. A pending proposal skips the gate and skill checks, so it stays pending even if a covering rule or lesson is added later; do not assume every pending proposal is still uncovered.

## The pending file

`.thumbgate/pending-review.json`, pretty-printed and sorted by id, so two runs over the same
evidence produce the same file and a diff shows only real change.

```json
{
  "version": 2,
  "phase": 1,
  "proposals": [
    {
      "id": "rp_4b0f1c9a2e7d5b31",
      "kind": "rule",
      "signal": "repeated-dead-end",
      "status": "pending",
      "observed": "The same action was thumbed down 2 times in 14 days and no rule is in force about it: \"npm publish --dry-run\"",
      "evidence": [
        { "source": "feedback-log.jsonl", "ref": "f1", "at": "2026-12-10T14:00:00.000Z", "excerpt": "npm publish --dry-run" }
      ],
      "change": { "target": "auto-promoted-gates.json", "action": "warn", "pattern": "(?:^|[;&|]\\s*|\\bsudo\\s+)npm\\s+publish\\s+--dry-run(?=$|\\s|[;&|])" },
      "confidence": 0.6,
      "acceptanceCheck": "The adopting phase must replay scripts/lesson-to-check.js backtest on /…/ over the last 30 days of calls, show 0 false blocks on the calls the person let through, and keep the eval-holdout --verify grade with no lost catch.",
      "occurrences": 2,
      "firstSeenAt": "2026-12-13T21:00:00.000Z",
      "lastSeenAt": "2026-12-13T21:00:00.000Z"
    }
  ]
}
```

The id is a hash of the phase-independent triple (kind, signal, subject), never a counter and never
the run time, so a later phase can adopt or reject a proposal by id across runs.

## The journal and rollback (the piece of Phase 5 that makes this safe)

Every proposal written is appended to `.thumbgate/review-journal.jsonl` (known limit: the pending file is saved first, so if the journal append fails afterwards that proposal stays pending without a journal entry, and an unchanged retry does not append it):

```json
{"at":"2026-12-13T21:00:00.000Z","event":"proposed","id":"rp_4b0f1c9a2e7d5b31","kind":"rule","signal":"repeated-dead-end","confidence":0.6,"file":"pending-review.json","proposalHash":"<sha256 of the sorted-key proposal>"}
```

`rollback <id>` already restores a journaled applied change: it finds the newest `applied` entry for
that id, reads the backup named in it, refuses if the bytes do not match the journaled
`beforeSha256`, writes the backup back atomically, and appends a `rolled-back` entry. Phase 1 applies
nothing, so for a proposal this phase wrote the answer is:
`Phase 1 only proposes: rp_… has nothing applied, so there is nothing to roll back`. The path is
built and tested now so later phases adopt through the same journal.

## Commands

One review by hand, in a checkout:

```bash
node scripts/session-review.js review
node scripts/session-review.js review --json
node scripts/session-review.js rollback <proposal-id>
```

`--days=N` widens or narrows the evidence window (default 14) for feedback and transcript signals. It does not filter the audit override count behind `high-override` proposals, so older overrides can still produce one. `--feedback-dir=<dir>` points at
another store.

Exit codes: `review` 0, or 2 when `--apply` is passed (the flag is refused); `rollback` 0 when
something was restored, 1 when nothing was.

### Wiring it to `thumbgate review`

`thumbgate <command>` is dispatched by the `switch (COMMAND)` in `bin/cli.js`. Two cases make the
alias real.

```js
case 'review':
case 'session-review': {
  process.exitCode = require(path.join(PKG_ROOT, 'scripts', 'session-review')).reviewCmd(process.argv.slice(3));
  break;
}
case 'rollback': {
  process.exitCode = require(path.join(PKG_ROOT, 'scripts', 'session-review')).rollbackCmd(process.argv.slice(3));
  break;
}
```

Until those cases are in a working `bin/cli.js`, `node scripts/session-review.js` is the command.

Only if `bin/cli.js` at the head you build from is truncated (current main already has the `review` case and its `reviewCmd` call, so look for an existing case first to avoid a duplicate `switch` label): on 13 Dec 2026 the file at `f647af5` is a 2,672-byte
truncation of the real 7,000-line CLI (it ends with `// ... (truncated for this example ...)` and
`console.log('CLI restored with review command');`). If it is, restore it from the last good commit before
adding a case:

```bash
# the last good bin/cli.js before fdb2bde/f647af5
cd "$(git rev-parse --show-toplevel)" && git checkout 78908785400e814de330741612f9338a9fbfca80 -- bin/cli.js
```

## Tests

`tests/session-review-phase1.test.js`, 13 tests, run with
`node --test tests/session-review-phase1.test.js` on Node 24.14.0: 13 pass, 0 fail. Covered: the
empty case; a repeated dead end; a correction and a recovery parsed from a real transcript file
(the feedback-row `whatToChange` path has no test yet); a proposal that duplicates a rule in force (not written); a
hand-made rule with human overrides (proposed, and not swallowed by its own gate); stable ids across
two runs with no second write and no second journal line; nothing applied and `--apply` refused,
with the gates file byte-identical and no skills directory created; a journal line for every written
proposal; rollback saying a pending proposal has nothing to undo; rollback restoring a journaled
applied change; a tampered backup refused; and the command line end to end.

## What Phase 1 deliberately does not do

- No adoption. No gate, check, skill or lesson is written. There is no `--apply` path, and adding one
  is Phase 2, behind the labelled eval set and the adoption gate.
- No scheduling. Nothing runs at session end yet; the review is a command.
- No LLM in the loop. Every signal is a rule over local files, so a proposal is explainable from its
  evidence lines alone.
- No network. Nothing leaves the machine.
- No automatic expiry of pending proposals. A later phase adds adopt and reject by id.

## Limits

- The window is 14 days by default and the evidence keeps at most 5 lines per proposal.
- Transcript discovery reads only the 20 newest transcript files and stops below depth 3, so a correction inside the window can still be missed.
- `~/.claude/projects` is read when present; a machine with no transcripts simply gets the feedback
  and audit signals.
- A recovery is only recognised inside one transcript file: a call that fails in one session and is
  fixed in the next is not paired.
- The pattern in a dead-end proposal is `null` when `lesson-to-check` cannot be loaded; the
  acceptance check then says the adopting phase must draft it first.
- A proposal whose content does not change is not journaled again, so the journal records writes,
  not runs.
