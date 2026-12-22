---
review: adversarial
reviewer: egm-design
doc: docs/designs/2026-12-22-kiro-hooks.md
doc_sha256: f893dc9e373c8354d1cb2a27dbec5a43bbf5c05b18e2cf8e10a1da84dbd10209
reviewer_run: af4341ae349f35722
verdict: GO
blockers: 0
---

The reviewer's final message, copied as delivered. It read the doc at the hash above (revision 1b35a40). An earlier round on an earlier revision returned NO-GO with one Blocker (the self-protect guard could be bypassed); that was fixed in code and doc before this round.

# Design review: Kiro hooks (2026-12-22-kiro-hooks.md)

Checked against `scripts/kiro-hook-gate.js`, `scripts/pax-hook-gate.js`, the `kiro-*` cases in `bin/cli.js` (5657-5689), `config/gates/default.json` and `scripts/recent-commands.js`. I could not run anything, so the regex bypasses below are hand-traced. The Kiro tool-name and hook-format points come from my recollection of Kiro and could be out of date. I flag them as "verify", not as proven.

## Standard compliance
The doc meets the Alternatives Rule and has a Risks section, and it gives concrete reasons for each rejection. None of the rejections is attributed to a maintainer. Gaps:
- There is no success metric beyond "compass shows a non-zero line". That only shows the hook is wired. It says nothing about how often the gate blocks wrongly.
- Latency is "accepted" with no number.
- The alternatives omit three options. One is the fail-open versus fail-closed choice when the engine errors. Another is running the steering sync from a hook, which would fix the staleness the doc concedes. The last is a shell wrapper that makes a missing binary fail closed.

## What the doc honestly accepts as a limit
These are disclosed and not held against it:
- A missing binary or a timeout may fail open.
- Unmapped Kiro payload shapes may pass.
- Nothing was tested in live Kiro.
- Self-protection is "a speed bump, not a sandbox".
- The steering file goes stale and is overwritten on each run.
- `init` overwrites hand edits to the hook file.
- Windows is unsupported.
- `host-events.jsonl` is not rotated.

## What it overclaims
- Goal 1 and the Overview promise that force push, secret read and catastrophic delete block. The doc's own trade-offs undercut that (see M1).
- The Plan says "fails closed (exit 2)". That holds only inside `runKiroGate` (see M2).
- The Plan says a shell command that names `.kiro` and mutates files "is denied". The regex is easy to dodge (see M4).
- "Stored exactly as in Claude Code" and "per session" do not hold (see M6).
- The Plan says "warnings go to stderr", but `bin/cli.js:5661` writes exit-0 advisories to stdout.

## Findings

### Major

**M1. The headline Goal contradicts the mapper's coverage.**
- Quote: "A hard gate (force push, secret read, catastrophic delete) proposed by Kiro makes the hook exit non-zero" (line 20).
- Lines 76 and 78 admit that a `fs_read` carrying an `operations` array leaves the path empty. In that case `file_path` is `''` and the secret-read gate cannot match.
- The Write branch (`kiro-hook-gate.js:46`) reads only `content|file_text|text`. The doc says the mapper reads `new_str`, but only the Edit branch does. A `fs_write` with `insert`, `append` or `str_replace` gets empty content, so content-based gates such as secrets in written content never see it.
- Probably unmapped, so they pass under their own names (verify): `use_aws`, `deleteFile`, `readMultipleFiles`, `fsAppend`. `use_aws` is the notable one, since Kiro is an AWS product and AWS delete operations are catastrophic.
- Recommendation:
  - Read `new_str` in the Write branch.
  - Handle `operations[]`.
  - Map `use_aws` onto a synthetic Bash `aws <service> <op>`.
  - Reword the Goal to "for mapped tools".
  - Add tests for these shapes.

**M2. Fail-closed is only partly true, and the doc's reasoning about exit codes is inconsistent.**
- `bin/cli.js:5659` calls `readFileSync(0)` outside any try block, with no `.catch`. A module-load failure, an unsupported Node version or a stdin error ends in an uncaught exception, which exits 1, not 2.
- Line 52 says exit 1 and exit 2 are equivalent because Kiro blocks on "any other exit code". Line 77 says the design does not rely on that rule. Both cannot hold.
- If Kiro blocks only on 2, as other hosts do, then a crash, exit 127 for a missing binary, and the 20 s timeout all fail open.
- Recommendation:
  - Wrap the whole `kiro-gate` case in try/catch and exit 2.
  - Add an internal watchdog around 15 s that exits 2, so Kiro's 20 s timeout never decides the outcome.
  - Make the hook command a small `sh -c 'command -v thumbgate … || exit 2; thumbgate kiro-gate'`. A missing binary then fails closed whatever Kiro does.

**M3. The Kiro contract the whole feature rests on is unverified.**
- Quote: "Not tested inside a live Kiro" (line 80).
- Unverified items: the `{"version":"v1","hooks":[…]}` format, the trigger names `PreToolUse` and `PromptSubmit`, `USER_PROMPT`, `timeout` being in seconds, snake_case stdin fields, and which Kiro surface (IDE or CLI) reads `.kiro/hooks/*.json`.
- My recollection differs from the doc:
  - The Kiro IDE uses `.kiro.hook` files with `when/then`.
  - The Kiro CLI keeps hooks in agent config with `timeout_ms`, where exit 2 blocks and other non-zero codes only warn.
  - If timeouts are in milliseconds, `20` means 20 ms, and every hook times out.
  - Docs may have changed since my knowledge cutoff.
- Failure modes: if a payload sends `toolName` in camelCase, the code at line 128 blocks every call and bricks the agent. A wrong format means the gate is silently absent.
- The doc discloses this, but `init` still writes the file and tells the user nothing about it being unverified.
- Recommendation: capture a real Kiro payload as a fixture before merge, or have `init` print "unverified until `thumbgate compass` shows a Kiro gate check". This becomes a Blocker if the format or trigger names turn out to be wrong.

**M4. Self-protect is easy to bypass, and the doc misses the existing backstop.**
- `SHELL_MUTATION_RE` needs whitespace or `;|&(` before the command word.
- `bash -c 'rm -rf .kiro/hooks'` has a quote before `rm`, so it passes. `KIRO_NAME_RE` matches, but the mutation regex does not.
- `cd .kiro/hooks && : > thumbgate.json` passes because `>` is matched only when `.kiro/` follows it. Others that pass: `curl -o`, `tar -x -C`, `rsync`, `patch` and `git apply`.
- One backstop exists that the doc never mentions. The engine's `self-protect-config` pattern in `config/gates/default.json:833` includes an unanchored `thumbgate\.json`, so a command that names that file is blocked anyway. Directory-level operations such as `rm -rf .kiro` slip past both.
- Nothing protects `.kiro/steering/*`, `.kiro/settings/mcp.json`, or any `.kiro/agents` hook config. See M5 for the steering file.
- Recommendation: the simple fix is to add `\.kiro/(hooks|settings|agents|steering)` to the `self-protect-hooks-disable` pattern. Also deny any Bash call that names `.kiro/hooks` unless it is plainly read-only.

**M5. The steering file is a leakage and instruction-injection channel.**
- Quote: "always-on context built from lesson text … should be gitignored by the person (nothing adds the entry)" (line 86).
- `recent-commands.js` stores raw command text with no redaction. The doc says lessons come from "captured last commands" and does not mention scrubbing them before they go into a working-tree file. I could not confirm whether lesson text includes the raw command. If it does, secrets could end up in a file that is likely committed. That would be a Blocker.
- `--home` writes one lesson set that every workspace then loads as always-on context. Lessons from one project then reach other projects. `searchLessons('')` appears to be unscoped.
- The agent can overwrite the file with its Write tool, which creates persistent injection across sessions.
- The doc's mitigation ("treat the file as data") is advice to the model, not a control.
- Recommendation: scope lessons to the project, run them through the secret scrubber, write the gitignore entry (or refuse to write unless the path is ignored), and protect the file.

**M6. Capture does not behave "exactly as in Claude Code".**
- Per `bin/cli.js:5668-5679`, the session id arrives only from `KIRO_SESSION_ID` or the stdin fallback. The doc says the prompt comes in `USER_PROMPT`, so the id is probably usually absent.
- `recent-commands.js:47` lets a row with no session id match any caller. With two Kiro sessions open, a thumb can attach to the other session's command. Auto-promote can then turn the wrong command into a blocking gate.
- Related: the correction on a bare thumbs down depends on the model obeying "ask … save with `capture_feedback`". That is the same dependency that Alternative 3 rejects.
- Recommendation: state the join rule, and skip last-command attachment when there is no session id.

### Nit

- **Doc and code drift.**
  - Warnings go to stdout in code, not stderr as the Plan says.
  - The tool-name lists differ: the code also accepts `edit_file`, `read_code` and `create_?file`.
  - The doc says the PromptSubmit child limit is "14 s … below the hook's 20 s" and that is consistent. The `--wire-hooks` claims are not checked here.
- "Kiro's own review on 21 Dec 2026" has no link or source.
- `host-events.jsonl` is writable by the agent, so counts can be forged. It is a new log; Pax reuses `recordHookTiming`. The doc does not say why it is separate.
- On release phrases, `child.stdout` is forwarded raw and unbounded into the agent context (`kiro-hook-gate.js:179`).
- `thumbgate` is resolved from PATH, so a shim in an agent-writable PATH directory would replace it. State that this is out of scope.
- Windows is "not supported", but the doc does not say `init` refuses there. The Kiro IDE has many Windows users, so refuse or warn rather than write a hook file that cannot work.
- A very large `USER_PROMPT` env var could exceed OS limits and make the hook fail to start. That is non-blocking but silent.

VERDICT: GO | BLOCKERS: 0

No verified Blocker, but M1 to M6 should be fixed or explicitly accepted before the build. M3 and M5 become Blockers if my recollection of the Kiro format is right, or if raw commands reach lesson text.
