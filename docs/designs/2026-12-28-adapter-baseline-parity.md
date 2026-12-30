# Design Doc: the same security baseline on every host adapter

## Problem

ThumbGate's security baseline (`scripts/security-baseline.js`) is a deterministic floor applied after the gate engine on Claude Code, Cursor, Pax and Kiro. Two adapters, Freehand and the Claude Agent SDK, return the engine verdict without it, so a call the baseline would stop on the other hosts is allowed there. In Pax code mode (`run_code`) the Python snippet is checked as one command string, so a shell command written inside it is not checked like a shell call. Pax and Kiro self-protection recognises a changing command (`rm`, `mv`) only when written bare, not with a directory path.

## Goals and non-goals

Goals: the same security baseline decides on every host (deny findings and the findings that must always block where no prompt exists; a plain baseline ask stays a prompt where the host has one and an allow where it has none, as today); each fix covered by a test that fails without it. Non-goals: reading commands built at run time in code mode; changing the baseline rules; changing the engine.

## Plan

Glossary: Freehand, Kiro, Pax and the Claude Agent SDK adapter are host adapters, the glue between an AI coding agent and ThumbGate's check; Claude Code and Cursor also have hooks and can show approval prompts, as can the SDK, while Freehand, Pax and Kiro cannot. A *hold* is a block a person's thumbs-down puts on an action (`thumbgate holds list` shows holds, `holds release` or `holds off` clears or disables them, which only a person may do). *Self-unblock* and *guard tampering* are an agent clearing a hold or editing ThumbGate's own settings; *self-protection* refuses an agent's attempt to change or remove ThumbGate's hook files (`SHELL_MUTATION_RE` is the pattern that recognises a changing shell command next to those files). The *block log* is the local file where each block is recorded. Person overrides are applied by `finalVerdict` on Freehand, Pax and Kiro (a person's approve-once code from the dashboard or chat), not by the SDK path.

Terms: the gate engine (`scripts/gates-engine.js`) judges one tool call. `applyBaseline` (`scripts/security-baseline.js`) takes the engine's verdict text and returns it unchanged, or with a baseline deny, ask or warning. `finalVerdict` (`scripts/pax-hook-gate.js`) calls `applyBaseline`, then turns the findings a host without an approval prompt cannot ask about into blocks (self-unblock, guard tampering, unparsable or oversized commands, catastrophic denies); a plain baseline ask stays an allow on those hosts, as it already does on Pax and Kiro. Pax is a coding agent whose code mode (`run_code`) runs a Python snippet that can call `shell("...")`.

1. Freehand has no approval prompt, so after the engine it takes `finalVerdict`, the step Pax and Kiro already use.
2. The Claude Agent SDK adapter passes the engine verdict (JSON text) through `applyBaseline` and parses the result. Freehand and the SDK run the engine with `recordAllowed: false` and note the command as the session's latest (`rememberAllowedShellCommand`) only when the final verdict does not block it, as Pax and Kiro do. An `ask` verdict on the SDK is recorded before the person answers, since the command can still run. Pax now accepts a quote or backtick before the command, like Kiro. The SDK can show approval prompts, so an ask stays an ask there; under a permission mode that auto-approves every ask the SDK host's own setting decides, as with Claude Code's hook today. The SDK path does not apply person overrides (`applyPersonOverrides`), which the promptless hosts do; that is intended: the SDK has no dashboard approve-once channel. A failure still fails open unless `THUMBGATE_SDK_FAIL_CLOSED=1` (the default every other adapter has: a crash in ThumbGate does not stop the agent).
3. Pax code mode: the whole snippet gets `finalVerdict` as before the change; in addition, each string literal passed to `shell(...)` or `bash(...)` (single or double quoted, with an optional r/b/u prefix; an r-prefixed string is read raw; Python escapes \n \t \r \xNN \uNNNN decoded) is run through the engine and `finalVerdict` as a `Bash` call, and the first block stands. More than 50 distinct literals fail closed with a block (gate id `code-mode-too-many-calls`); repeated literals are checked once. The limit is stated plainly: `subprocess`, `os.system`, renamed wrappers, implicit concatenation, `+`, triple quotes, octal and `\N{}` escapes are not read, and a `shell(` inside a comment is read like code. A command built at run time (an f-string with placeholders, variable, concatenation, triple quotes, keyword arguments other than a leading `command=`, backslash-newline continuations) is not read and stays the known limit.
4. Pax and Kiro self-protection: `SHELL_MUTATION_RE` accepts a directory prefix before the changing command only when the prefix is an executable directory (`/bin/`, `/usr/bin/`, `/usr/local/bin/`, `~/bin/`, a Windows `System32\`) or an explicit `./` or `../` path, so `/bin/rm`, `~/bin/rm`, `node_modules/.bin/rm`, `$HOME/bin/rm`, `/bin//rm`, `rm.exe` and a leading-backslash `\rm` are read as `rm` while a file argument such as `docs/install` or `scripts/cp` is not; it also requires that a bare command word (`rm`, `mv`, `cp`, `tee`, `truncate`, `dd`, `install`, `ln`, `chmod`, `unlink`, `rmdir`, and on Kiro `find`) is not followed by a word character, `.`, `/` or `-`, so `docs/install.md` is not read as `install`; `sed -i.bak`, `sed --in-place=.bak` and `perl -pi.bak` are unaffected.

## Alternatives considered

- Block every code-mode snippet that calls `shell`: too many false blocks for ordinary code-mode work.
- Parse the Python properly: a second parser to keep in step for little gain; literals cover the written-out case and run-time-built commands stay the known limit.
- Leave Freehand and the SDK as engine-only: rejected, it leaves the gap the Problem describes.
- Move `finalVerdict` and the regex into a shared module: cleaner, but a larger change to hosts that ship today; Freehand imports the Pax module's `finalVerdict` for now and a shared module is a follow-up.
- Run the baseline's own shell parser over the literals instead of the engine: the engine adds learned rules and holds, which the literals should meet too.
- Fail closed on any `shell(` call with a non-literal argument: rejected for this release, f-string commands are common in ordinary code mode and the block rate is unmeasured.

## Detailed Implementation Plan

1. `scripts/freehand-hook-gate.js`: call `runAsync(input, { recordAllowed: false })`; after it, set `verdict = require('./pax-hook-gate').finalVerdict(verdict, input, { host: 'freehand' })` before `verdictToFreehand`, then call `rememberAllowedShellCommand(input, engineOut)` only if the exit is not 2.
2. `adapters/claude-agent-sdk/index.js`: in `preToolUse`, run the engine with `{ recordAllowed: false }`, serialise the engine result, call `applyBaseline(text, input, { env, host: 'claude-agent-sdk' })`, parse it, and call `rememberAllowedShellCommand` unless the result denies or blocks. The existing catch (fail open unless `THUMBGATE_SDK_FAIL_CLOSED=1`) is unchanged.
3. `scripts/pax-hook-gate.js`: add `CODE_SHELL_CALL_RE`, `pyUnescape` and `codeShellCommands(code)` (exported; sets `tooMany` past 50); in `runPaxGate`, for `run_code` apply `finalVerdict` to the whole snippet, deny with `code-mode-too-many-calls` (a direct deny, not in `ALWAYS_BLOCKED`; a different id from the baseline's `shell-too-many-possibilities`) when `tooMany`, then loop the literals, run the engine on `{ ...input, tool_name: 'Bash' }`, apply `finalVerdict`, stop at the first block.
4. `scripts/pax-hook-gate.js` and `scripts/kiro-hook-gate.js`: `SHELL_MUTATION_RE` gets the optional executable-directory prefix `(?:(?:~|[A-Za-z]:)?[\\/]{0,2}(?:[^\s;|&'"`\\/]+[\\/]+){0,12}(?:\.?s?bin|System32)[\\/]+(?:\.[\\/]+)*|\.{1,2}[\\/])?` before the command, and `(?![\w./-])` directly after the bare-command alternation group (an optional `(?:\.exe)?` sits between the group and the lookahead), inside that group: `rm|mv|cp|tee|truncate|dd|install|ln|chmod|unlink|rmdir` (Kiro also `find`). The `sed`, `perl` and Kiro-only `python -c`, `node -e`, `ruby -e`, `git ...` alternatives keep their plain `\b` ending, so `sed -i.bak` is still read. A trailing global lookahead is wrong and must not be used.
   Order in code mode: (a) `finalVerdict` on the whole snippet; (b) if more than 50 distinct literals, deny `code-mode-too-many-calls`; (c) for each literal in order: `selfProtectReason` (deny id `self-protect-pax-hooks`), then the engine and `finalVerdict` as a `Bash` call; the first block stands. `pyUnescape` also decodes `\" \' \\`; unknown escapes are left as written.
5. Tests: `tests/freehand-hook-gate.test.js`, `tests/claude-agent-sdk-adapter.test.js`, `tests/pax-hook-gate.test.js`, `tests/kiro-hooks.test.js`, each added case fails on the old code (checked for Freehand and the SDK; the Pax and Kiro cases exercise new behavior and are asserted directly). Cases: Pax: `thumbgate holds release` written as the snippet itself is blocked (the whole-snippet path), literal `holds release`/`holds off`/`command=` forms blocked, `holds list` and `print(1+1)` allowed, an escaped newline, 51 distinct literals blocked with the gate id in the reason and 5 allowed, an r-prefixed literal, repeated literals checked once, `rm .clai/settings.json` inside a literal blocked, `sed -i.bak`, `perl -pi.bak` and `/bin/rm` blocked and `docs/install.md` allowed. Kiro: `sed -i.bak`, `sed --in-place=.bak`, `perl -pi.bak`, `/bin/rm`, `/usr/bin/env /bin/mv`, `cd p && /bin/rm` blocked; `/bin/cat`, `docs/install.md`, `src/mv/a.txt`, `scripts/cp.sh` allowed. Freehand and SDK as before.

## Files

- `scripts/freehand-hook-gate.js`
- `scripts/pax-hook-gate.js`
- `scripts/kiro-hook-gate.js`
- `adapters/claude-agent-sdk/index.js`
- `tests/freehand-hook-gate.test.js`
- `tests/claude-agent-sdk-adapter.test.js`
- `tests/pax-hook-gate.test.js`
- `tests/kiro-hooks.test.js`
- `.changeset/adapter-baseline-parity.md` (release notes entry)

## Rollout and measure

Ships in the next release with release notes naming Freehand and Pax code mode. No new switch; `THUMBGATE_ENFORCEMENT=warn` demotes the non-catastrophic baseline rules as on every host, and rollback is reverting the release. Success: the new tests plus the block log showing no new blocks on `thumbgate holds list` style reads.

## Risks and mitigations

- A harmless call blocked on Freehand: same rules as Pax and Kiro, which already ship; the tests keep `thumbgate holds list` allowed.
- Code mode cost: at most 50 extra engine runs per snippet, each a normal gate call (measured about 0.6 s for a 12,000-character command, far less for short literals); Pax has no overall budget for the loop (50 runs at the measured 0.6 s would be about 30 s in the worst case); a snippet that outlasts Pax's hook time limit is handled by Pax's own timeout rule, which this change does not alter, and a follow-up adds a deadline like Freehand's. More than 50 is a block, not a skip. Freehand's final step is synchronous and sits outside its time budget; it takes milliseconds on normal commands.
- Freehand users will now see blocks they did not see before, the same ones Pax and Kiro users already see. The release notes say so.
- Run-time-built commands in code mode remain unread: this narrows the gap, it does not close it.
- A directory-prefixed word wrongly read as a changing command: the prefix must end in an executable directory (`bin/`, `.bin/`, `sbin/` or `System32\`, at most 12 path segments so the match stays fast) or be an explicit `./` or `../`, followed by the exact command name. `/bin/cat`, `docs/install` and `scripts/cp` stay allowed (tested). Any argument that itself ends in such a directory or `./` (`./install`, `x/bin/cp`) is still read as a command; this fails safe and only matters when the same command names a protected path.
- Known limits of the self-protection match: commands in other directories (a Homebrew `libexec/gnubin/rm`), commands behind a variable (`$RM`), and, on Pax, the `find`, `python -c`, `node -e` and `git` forms that Kiro also reads.

<!-- design-review
verdict: GO
doc_sha256: eff2c8550f01e480071ca37e1611653ed86e53db36aee62c582f911226ecdef2
author_run: session_01XTbxEapK1ZHVXDQh64WpAJ
stamped_at: 2026-12-29T13:42:39Z
egm_commit: d306fb1fe813115d2ee5da11abb3fc949f4962ee
review comprehension: docs/designs/reviews/2026-12-28-adapter-baseline-parity/comprehension.md
report_sha256 comprehension: e1a2b4affed4775a3f6ff19dc8ec056bed2ca34907bc0b6782dac511b01b640a
review adversarial: docs/designs/reviews/2026-12-28-adapter-baseline-parity/adversarial.md
report_sha256 adversarial: b1d28ce7dafa6648e75e8e41fe2f977cd6104ad97705315c27dfc242ac7333d4
review readiness: docs/designs/reviews/2026-12-28-adapter-baseline-parity/readiness.md
report_sha256 readiness: 34ff4b8f46cfd18cb49926a873abbd3aabea15218a564aa4d17852c2900474ab
-->
