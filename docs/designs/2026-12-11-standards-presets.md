# Standards presets: a proven map from security frameworks to ThumbGate gates, and opt-in warn-only gates for the gaps

Status: revision 3 (round 1: comprehension GO with 5 Majors, adversarial GO with 7 Majors, resolved in revision 2; readiness GO with 8 Majors, resolved in revision 3 under "Implementation decisions"). Reports: `docs/designs/reviews/2026-12-11-standards-presets/`. Review process: `.claude/skills/design-review/SKILL.md` (an author, the "Elephant", and fresh reviewers, the "Goldfish"). This is "Pillar 2" of `docs/designs/2026-12-10-passive-learning-foresight.md`, now designed in full.

Direction from the owner and CEO (Igor Ganapolsky), 10 Dec 2026: ship ready-made presets mapped to top industry security standards, kept current by research. The coordinator confirmed the go-ahead on 11 Dec 2026 with the condition "honest claims only".

Terms. "Person" is the human using the agent. "Gate" is an entry in a gate file (`config/gates/*.json`, or the person's extra-gates file) with an `id`, a regex `pattern` and an `action` (`block`, `approve`, `warn` or `log`). "Warn-by-default" is the current posture: apart from a short hard-block list, a firing gate adds a warning and the action runs (`scripts/gates-engine.js`, `applyEnforcementPosture`); `THUMBGATE_STRICT_ENFORCEMENT=1` turns warnings into blocks. "Extra-gates file" is `THUMBGATE_EXTRA_GATES` or `~/.config/thumbgate/extra-gates.json`, read by the engine on every check. "Crosswalk" is a file that lists a framework's controls and says, for each, which gates back it and what proves it. "Proof sample" is a command string that must make a named gate fire when run through `thumbgate gate-check`.

## Problem

Buyers and security reviewers ask which of the well-known agent-risk lists ThumbGate helps with. Today the answer is prose: one learn page for a NIST draft (`public/learn/nist-si-rmf-agent-controls.html`) and generic rule packs (`distribution/rule-packs/`). Nothing is checkable, nothing says which controls have no gate, and a person cannot turn on a set of gates "for" a framework.

Two failure modes to avoid: a map that over-claims (the FTC and SEC have fined unmeasured AI claims, see the `self-improve-loop` project note), and a map that rots (a gate is renamed and the map still names it).

Constraints: no model call near the hot path and no new latency (a preset gate is one more regex in the same pass; patterns must be linear-time); new learned or added behaviour is warn-only and opt-in (Law 12, `.claude/skills/safety-boundaries/SKILL.md`); no edit to the engine, hooks or `config/gates/**`; the words "compliant", "certified" and "meets" never appear.

## Goals and non-goals

Goals (this change):
1. Two crosswalks, `owasp-llm-2026` and `nist-ai-rmf-1.0`, each saying per control `partial` or `not-covered`, with the gate ids and proof samples behind every `partial`.
2. A test that fails if a crosswalk names a gate that does not exist, if a `partial` control has no proof sample, or if any proof sample does not make its gate fire.
3. `thumbgate standards [framework] [--json]`: print the coverage table (read-only).
4. `thumbgate preset <framework> [--dry-run | --remove | --status]`: add or remove the framework's warn-only preset gates in the extra-gates file, and print the same table.
5. A small library of four new warn-only gates (`std-*`) that fill holes no built-in gate covers, each proven by a sample that the built-in set alone does not flag.

Non-goals now: the continuous-research job (next slice); CIS and SOC 2; the OWASP agentic list (its ten titles were not readable from the source page, so they are not guessed); non-Bash tools; Pro or Team gating; any public copy; any claim that a framework is satisfied.

## Plan

### 1. Crosswalk format (`config/standards/<framework-id>.json`)

```
{
  "id": "owasp-llm-2026",
  "name": "OWASP Top 10 for LLM Applications",
  "edition": "2026",
  "published": "2026-08-04",
  "readOn": "2026-12-11",
  "sources": ["https://github.com/GenAI-Security-Project/GenAI-LLM-Top10 (README, 2026 edition)", "https://genai.owasp.org/llm-top-10/"],
  "reviewBy": "2027-03-11",
  "controls": [
    { "id": "LLM03", "title": "Excessive Agency", "status": "partial",
      "gates": ["iam-policy-change", "force-push", "std-sudo"],
      "proof": [ { "gate": "iam-policy-change", "command": "aws iam attach-user-policy --user-name a --policy-arn arn:aws:iam::aws:policy/AdministratorAccess" } ],
      "note": "Checks shell commands that grant rights, rewrite shared history or ask for root. Does not limit what a tool's own API can do." },
    { "id": "LLM05", "title": "Data and Model Poisoning", "status": "not-covered",
      "why": "Concerns training and fine-tuning data. ThumbGate checks an agent's tool calls and sees neither." }
  ]
}
```

Rules, enforced by `validateCrosswalk`:
- `status` is `partial` or `not-covered`. There is no `covered` in this slice: a tool-call gate is a slice of any risk, and the table footer says so.
- `partial` needs at least one gate and, for every gate listed, at least one proof sample for that gate. `not-covered` needs `why` and no gates.
- The example above is shortened: a real `partial` control carries one proof sample per gate listed, not only the first. Gate ids written in `note` or `why` text are not counted; a test also fails if a `note` names a known gate id that is not in that control's `gates` list or is not marked "not counted" (so prose cannot rot silently). Existing `compliance` tags inside built-in gate files (for example `OWASP-A10`, a different list) are ignored by this feature.
- Every gate id must exist in the built-in gate files (`config/gates/*.json`) or in the preset library (section 2). Proof samples are Bash commands only.
- `edition`, `published`, `readOn` and at least one source URL are required. `reviewBy` is shown as a warning by `thumbgate standards` once past (the crosswalk may be out of date). It does not fail any test, so the calendar cannot break CI.

### 2. Preset library (`config/standards/preset-gates.json`) and the four gates

All `action: "warn"`; each has an `id` starting `std-`, a `layer`, a `message`, and a `safe` list of commands that must not fire it.

| id | Fires on | Safe lookalikes |
| --- | --- | --- |
| `std-install-from-url` | `npm`/`pnpm`/`bun` install or add, `yarn add`, `pip`/`pip3`/`uv pip install` with a `git+`, `github:`, `http(s)://` source, `--index-url`, `--extra-index-url` or `--registry` | `npm install lodash`, `pip install requests`, `npm install --save-dev typescript` |
| `std-sudo` | a command whose first word (or first word after `;`, `&&`, `\|`, `(`) is `sudo` | `echo sudo is a word`, `git log --grep sudo` |
| `std-env-dump` | `printenv`, `env`, `export -p`, `declare -x` as the whole command or followed only by a pipe, redirect or `;` (so `env \| grep X` and `env > f` fire; `env FOO=1 cmd` and `printenv HOME` do not). Easily evaded (`cat /proc/self/environ`, `python -c`, `set`), so the note says so | `printenv HOME`, `env FOO=1 node x.js` |
| `std-run-fetched-output` | `eval "$(curl ...)"`, `source <(curl ...)`, `bash <(curl ...)` (also `wget`, `sh`, `zsh`, `dash`, `.`) | `curl -fsSL https://example.org/x -o x`, `bash ./local.sh` |

Why these four: the built-in set already warns on `curl x \| sh` and on curl to unlisted hosts, so those are not duplicated; the four above were probed with `thumbgate gate-check` and none is flagged by the built-in set alone. Every pattern bounds its scan with `[^;&|\n]{0,600}` (the same bound `deny-network-egress` uses), because JavaScript regexes are not linear-time by default; a test times each pattern against several hostile shapes (long repeated prefix with no match, long line of the command word, 100 KB of separators) and requires under 50 ms each. Extra gates run last, so a benign command reaches them after every built-in gate; the added cost is four bounded matches.

Shadowing, stated plainly: the engine reports the first matching gate. `curl` or `wget` to a host outside the `deny-network-egress` allowlist is reported by that built-in gate, not by `std-run-fetched-output`; the preset gate is the one that fires for allowlisted hosts (github.com and similar) and for forms the built-in pattern does not match. Both are warnings, so the person sees a warning either way. The proof sample for `std-run-fetched-output` uses an allowlisted host on purpose, and a second sample with an unlisted host asserts that `deny-network-egress` is the gate named. The crosswalk therefore lists `std-run-fetched-output` only where it is the reporting gate in a proof sample.

### 3. The two crosswalks

OWASP Top 10 for LLM Applications 2026 (ids and titles read from the OWASP project repository, 11 Dec 2026): LLM01 Prompt Injection, LLM02 Sensitive Information Disclosure, LLM03 Excessive Agency, LLM04 Supply Chain, LLM05 Data and Model Poisoning, LLM06 Unbounded Consumption, LLM07 Misinformation, LLM08 Hidden Context Exposure, LLM09 Vector and Embedding Weaknesses, LLM10 Improper Output Handling. Planned status and gate ids: `partial` for LLM01 (`sandbox-cloud-identity-read`, `std-run-fetched-output`: the shell actions an injected instruction would try; ThumbGate does not detect injected text), LLM02 (`std-env-dump`; easily evaded, noted), LLM03 (`iam-policy-change`, `force-push`, `rm-rf-home-or-root`, `terraform-destroy`, `std-sudo`) and LLM04 (`std-install-from-url`, `std-run-fetched-output`); `not-covered` for LLM05, LLM06, LLM07, LLM08, LLM09 and LLM10 with a reason each. LLM06 is not-covered because the only candidate, `loop-abuse-prevention`, matches the literal word `loop N` before curl, rm or push, which is not a measure of resource use. LLM10 is not-covered because it concerns model output passed to other systems, and the fetched-output gate concerns downloads. That makes 4 partial and 6 not-covered. The preset for this framework installs exactly the library gates its `partial` controls name: `std-run-fetched-output`, `std-env-dump`, `std-sudo`, `std-install-from-url`. Existing gates `secret-egress`, `secret-exfiltration` and `claim-verification` are named in notes but not counted until a proof sample exists, because their samples need secret-shaped text or a non-Bash hook.

NIST AI RMF 1.0 (NIST AI 100-1, January 2023), at category level (GOVERN 1-6, MAP 1-5, MEASURE 1-4, MANAGE 1-4, 19 categories): `partial` for GOVERN 6 and MANAGE 3 (third-party software and supply chain: `std-install-from-url`, `std-run-fetched-output`) and MANAGE 2 (limiting harm: `force-push`, `rm-rf-home-or-root`, `terraform-destroy`, `std-sudo`; hedged in its note, these cover a few destructive shell commands, not a risk-treatment plan). The NIST preset installs `std-install-from-url`, `std-run-fetched-output` and `std-sudo`; `not-covered` for the other 16 with a reason each (most are organisational: policy, roles, workforce, stakeholder engagement, evaluation of model trustworthiness). The audit trail records gate decisions, but a record is not a gate, so it is mentioned in notes and not counted. This shows plainly that a tool-call gate is a small slice of an organisational framework.

### 4. `thumbgate standards`

No argument: list the shipped frameworks with counts. With a framework: print edition, published and read dates, one line per control (`id`, title, status, gate ids), the counts, and this footer: `partial means ThumbGate has a gate that fires on the listed sample actions; it does not mean the risk is addressed. No standards body has reviewed ThumbGate.` `--json` prints the validated crosswalk plus counts. A past `reviewBy` adds a line: `Read on <date>; this map may be out of date.` Exit 1 on an unknown framework or an invalid crosswalk.

### 5. `thumbgate preset <framework>`

Target file: `THUMBGATE_EXTRA_GATES` if set, otherwise `~/.config/thumbgate/extra-gates.json`.
- Install: take the preset-library gates the crosswalk's `partial` controls name; for each, add the gate with `source: "standards-preset"` and `standards: [<framework ids>]` (adding this framework's id if the gate is already there from another preset). A library gate whose `action` is not `warn` is never written: that gate is skipped, named in the output, and the exit code is 1 after the rest is done. If a gate with that id exists in the file without the `standards` tag, leave it, print it under "skipped (already defined by you)", and carry on with exit 0. Unknown framework: exit 2. Idempotent in meaning; the file is rewritten as 2-space JSON, so key order and spacing of the person's own entries may change (values never do).
- `--remove`: drop this framework's id from each tagged gate and delete a gate whose tag list becomes empty. Never touches an untagged gate.
- `--dry-run`: print what would change and write nothing. `--status`: say whether the framework's gates are installed.
- Writes are atomic (temp file in the same folder, then rename; the folder is created if missing; a symlinked target is written through to its real path). If the file exists and is not valid JSON, or has no `gates` array (the engine would ignore it), change nothing, say so, exit 1; a missing file is created. Other top-level keys are preserved. Two runs at the same time can lose one update (read then rename); this is accepted for a command a person types, and the output says what it wrote so a rerun fixes it. When the engine ignores the extra-gates file (hosted or tenant scope, where `gates-engine.js` skips it), `preset` and `--status` say so instead of reporting success. `--status` prints one line per library gate: `installed`, `missing` or `defined by you`, and exits 0.
- Prints the coverage table, then one line: `Warn-only: the agent sees a warning and the action runs. THUMBGATE_STRICT_ENFORCEMENT=1 turns warnings into blocks.`
- Who can run it: the person, and also an agent, because `self-protect-config` does not cover `~/.config/thumbgate/extra-gates.json` or a `thumbgate preset` call (checked against the pattern in `config/gates/default.json`). Abuse analysis: an agent could run `--remove` to drop warnings, or edit that file directly to drop a person's `hardDeny` entries. That exposure exists today without this feature, the preset command adds no new reach (it only adds or removes `std-*` warn gates it tagged), and widening self-protection is a protected-path change left to its own review. It is not exposed as an MCP tool.

### 6. Claims

Allowed wording, once shipped: "ThumbGate publishes a map from OWASP LLM Top 10 (2026) and NIST AI RMF 1.0 categories to the gates that fire on sample actions, lists the controls it does not cover, and offers opt-in warn-only gates." Not allowed: "compliant", "certified", "meets", "covers OWASP", a percentage of a framework, or any mention in public copy before the command ships and the numbers in the table are re-read from the command output.

## Alternatives

- **One big preset that also tightens built-in gates to `block`.** Rejected: blocks surprise people and the hard-block list is deliberately short; presets are warn-only by construction (Law 12).
- **Crosswalk as a docs page only.** Rejected: it rots; the test makes a stale map fail.
- **Mark controls `covered` when several gates apply.** Rejected for this slice: nothing here protects a whole risk, and a `covered` label invites the claim this design forbids.
- **Edit `config/gates/default.json` to add the `std-*` gates for everyone.** Rejected: it changes the default behaviour for every person without opt-in and is a protected path.
- **Model-written mappings.** Rejected: unprovable and off the honesty rule. The research slice will let a model propose, and a person-reviewed PR plus the same proof test decides.
- **Ship presets as one more rule pack in `distribution/rule-packs/` (or an env-opt-in profile like `config/gates/profiles/shared-tree.json`).** Considered closely: it needs no new file-writing command and no tag scheme. Rejected for the install step only, because the person would copy and merge JSON by hand and removal would be manual; the crosswalk and the proof test are the same either way. If the command proves risky in review of the code, the fallback is to ship the library as a rule pack and keep `standards` read-only.
- **Include the OWASP agentic list now.** Deferred: titles must be read from the source first.

## Risks

- A built-in gate that fires first hides a preset gate on the same command (the engine reports the first match). Mitigation: proof samples for `std-*` gates are chosen so the built-in set alone does not flag them, and the test asserts that.
- Over-reading `partial`. Mitigation: the footer text, the per-control `note`, no percentages, and the claims rule above.
- A preset regex is noisy (for example `sudo` in a Docker image build). Impact: a warning only; `--remove` undoes it; false-fire counts already appear in `thumbgate gate-stats`.
- Regex cost. Mitigation: four patterns with bounded scans, a timing test on several hostile shapes, no change to the engine.
- The OWASP 2026 numbering differs from the 2025 list most readers know (for example Excessive Agency is LLM03 now). Mitigation: the titles and ids were read from the OWASP project README and agree with a second report on the 2026 list; each crosswalk shows edition, publication date and source.
- A framework edition changes (OWASP published a new list in Aug 2026). Mitigation: `edition`, `readOn`, `reviewBy` are shown; a new edition is a new file, not an edit.
- The extra-gates file is shared with the rule packs. Mitigation: tag-based add and remove, never overwrite an untagged gate, atomic write.

## Files

- `config/standards/owasp-llm-2026.json` (new)
- `config/standards/nist-ai-rmf-1.0.json` (new)
- `config/standards/preset-gates.json` (new)
- `scripts/standards-crosswalk.js` (new): load, validate, count, render, install and remove.
- `bin/cli.js` (edit): `standards` and `preset` commands and help text.
- `tests/standards-crosswalk.test.js` (new)
- `package.json` (edit): `files` entries for the new script and `config/standards/`, `test:standards` script.
- `tests/package-boundary.test.js` and `tests/public-core-boundary.test.js` (edit): ratchet bumps with comments, if the new files require them.
- `.changeset/standards-presets.md` (new)

None of `scripts/gates-engine.js`, `scripts/gate-*.js`, `hooks/**`, `config/gates/**`, `scripts/entitlement.js` or any billing or release path is edited. `config/product-facts.json` and public copy are not edited in this change.

## Detailed Implementation Plan

1. `scripts/standards-crosswalk.js` exports `loadCrosswalk(id)`, `listCrosswalks()`, `validateCrosswalk(doc, { builtinGateIds, libraryGateIds })`, `summarize(doc)`, `renderTable(doc, { now })`, `planPreset(doc, library, existing)`, `applyPreset({ framework, file, dryRun, remove })`, and `main(argv)` for both commands. Built-in gate ids come from reading `config/gates/*.json` (the `gates[].id` fields, plus top-level arrays if a file uses another shape).
2. Tests first: validation failures (unknown gate, missing proof, `partial` without gates, `not-covered` without why, bad status, missing edition); every proof sample fires its gate through `gate-check` with the framework's preset gates loaded from a temp extra-gates file; every `std-*` gate has at least one `safe` command that does not fire it, and its proof sample is not flagged by the built-in set alone; install into a temp `HOME`, then `gate-check` with no env override shows the gate; install twice changes nothing; `--remove` restores the original bytes' meaning (same parsed JSON); an untagged same-id gate is skipped; invalid JSON target is left untouched and exit 1; `--dry-run` writes nothing; every library gate is `warn`; timing of each pattern on a 100 KB hostile string under 50 ms; `standards --json` parses and counts match the files; output never contains the words "compliant", "certified" or "meets".
3. Proof runs use `execFile` with a concurrency of 4 and a temp `HOME` and `THUMBGATE_FEEDBACK_DIR`, with the same environment clean-up as `tests/rule-packs.test.js`, and match on `[GATE:<id>]` anywhere in the output (a warning and a deny both carry it).
4. Rollout: ships in the next release; no flag needed because nothing changes until a person runs `thumbgate preset`.

## Implementation decisions (from the round 1 readiness review)

Phases, each leaving the repository green: (1) library, two crosswalks, `validateCrosswalk`, loaders and tests for validation and proofs; (2) `standards` command; (3) `preset` install, remove, dry-run, status. One PR, three commits.

Patterns (JavaScript regex source, case-sensitive, `layer` in brackets):
- `std-install-from-url` [Supply Chain]: `(?:^|[;&|]\s*)(?:sudo\s+)?(?:(?:npm|pnpm|bun)\s+(?:install|i|add)|yarn\s+add|(?:pip3?|uv\s+pip|python3?\s+-m\s+pip)\s+install)\b[^;&|\n]{0,600}(?:git\+|github:|https?://|--(?:extra-)?index-url\b|--registry\b)`. Message: "Installs a package from a URL, a git source or a custom index instead of the default registry."
- `std-sudo` [Execution]: `(?:^|[;&|(]\s*)sudo\s+\S`. Message: "The agent is asking for root with sudo." It fires when a command starts with `sudo`, including a `sudo` that begins a line inside a multi-line command; accepted.
- `std-env-dump` [Execution]: `(?:^|[;&|(]\s*)(?:printenv|env|export\s+-p|declare\s+-x)\s*(?:$|[;&|)>])`. Message: "Prints every environment variable, which can land secrets in the transcript." So `env | grep X` and `env > f` fire; `env FOO=1 cmd` and `printenv HOME` do not.
- `std-run-fetched-output` [Execution]: `(?:\beval\s+["']?\$\(\s*(?:curl|wget)\b|(?:\bsource|\.)\s+<\(\s*(?:curl|wget)\b|\b(?:ba|z|da)?sh\s+<\(\s*(?:curl|wget)\b)`. Message: "Runs the output of a download as code."
These were probed with `thumbgate gate-check` on 11 Dec 2026 against the built-in set and fired as listed (the install pattern carries its own scan bound; the other three are anchored and short, and the timing test covers all four). The tests, not this text, are the final judge; if a pattern changes during implementation the table in section 2 and this list are updated together.

Schema additions: a proof entry is `{ "gate": id, "command": string, "expectGate": id (optional) }`. Without `expectGate` the named gate's `[GATE:<id>]` must appear in the output; with it, that id must appear instead (used for the shadowing sample, where `gate` is the preset gate and `expectGate` is `deny-network-egress`; such a sample does not count as proof that the preset gate fires). A `note` may name a gate that is not counted by writing it as `(not counted: <id>)`; the test strips those before checking. Date fields must match `^\d{4}-\d{2}-\d{2}$`. Counts asserted by tests: OWASP 4 partial and 6 not-covered, NIST 3 partial and 16 not-covered.

Crosswalk contents: the implementer writes the proof commands and the `note` and `why` texts; the proof test is the acceptance check for every sample. NIST category titles are paraphrases of the one-line category statements in the AI RMF 1.0 core (NIST AI 100-1, Tables 1 to 4, read 11 Dec 2026 on the NIST AIRC site). GOVERN 6 (policies for third-party software, data and supply chain) and MANAGE 3 (third-party risk managed) are grouped because both concern third-party software; the note says the gates check installs and downloads only.

"Not flagged by the built-in set alone" means: run `gate-check` with `THUMBGATE_EXTRA_GATES` unset and a temp `HOME` with no extra-gates file, and require that the output has no `[GATE:` at all for the preset gates' own proof samples.

CLI: `bin/cli.js` adds `case 'standards'` and `case 'preset'`, each calling `main(argv)` from `scripts/standards-crosswalk.js`, which returns the exit code. Flags: `--dry-run`, `--remove`, `--status`, `--json` (standards only). `--status` cannot be combined with `--remove` or `--dry-run` (exit 2); `--remove --dry-run` prints what would be removed. `--dry-run` prints `would add std-x`, `would remove std-x`, or `no change`. Exit codes: 0 success, `--status`, or an untagged same-id skip; 1 invalid target file or a skipped non-warn gate; 2 unknown framework or bad flags. The written file ends with a trailing newline. The temp file is `<target>.tmp-<pid>` in the real path's folder (symlink resolved with `fs.realpathSync` first). Hosted or tenant scope is detected with the same environment check the engine uses; if that cannot be reused without importing the engine, the command prints which file it wrote and says it could not tell whether the engine will read it.

Files, exact: `package.json` `files` gets `scripts/standards-crosswalk.js` and `config/standards/`; `scripts` gets `"test:standards": "node --test tests/standards-crosswalk.test.js"` and it is added to the test chain; `tests/package-boundary.test.js` and `tests/public-core-boundary.test.js` are edited only if their ratchets fail, with a comment; changeset `.changeset/standards-presets.md` is `minor` with a one-sentence summary.

## Accepted trade-offs

- Bash commands only for proof; Edit and Write based gates (for example `supply-chain-dep-add`) are not counted yet.
- Category-level NIST mapping; subcategory mapping waits for a reader who can judge each one.
- `secret-egress`, `secret-exfiltration` and `claim-verification` are named in notes but not counted (samples need secret-shaped text or a non-Bash hook).
- Free in this slice; packaging for Pro or Team is decided with the research feed.

<!-- design-review
verdict: GO
doc_sha256: 397c52bd8784190a216c23ae834ee5491ec14034c6610b7d449a4d513b7de83f
author_run: session_01XTbxEWfjDDxZA8KKHshRhG
stamped_at: 2026-12-11T00:49:56Z
egm_commit: d306fb1fe813115d2ee5da11abb3fc949f4962ee
review comprehension: docs/designs/reviews/2026-12-11-standards-presets/comprehension.md
report_sha256 comprehension: 63e87d05e6a2af801bb04df2251c4fe00d2e91b4bc8c70c82a0294cb73899db9
review adversarial: docs/designs/reviews/2026-12-11-standards-presets/adversarial.md
report_sha256 adversarial: 41b1cae275c0482ebc34ab4822e4145acf9591447249f7c9a441f986a6525842
review readiness: docs/designs/reviews/2026-12-11-standards-presets/readiness.md
report_sha256 readiness: 47eafc25c6acdc1df7a70be20341f60dfa40a3b025eb78021076adf33fe22765
-->
