---
review: adversarial
reviewer: egm-design
doc: docs/designs/2026-12-14-inert-push-text.md
doc_sha256: ba1dc431ab38351cefbc3b5bfea99491482db8f6a90db6da1365e78dcf81aa00
reviewer_run: ad688e39bce489c74
verdict: GO
blockers: 0
---

Note on provenance: this file records seven adversarial rounds, each by a different fresh subagent. The verdict and `reviewer_run` in the front matter are round 7's, on the final text. The owner approved saving this combined record on 14 Dec 2026 (decision card, "Yes, save the report").

| Round | Doc revision reviewed | Subagent run | Verdict |
| --- | --- | --- | --- |
| 1 | 1 (quote cleaner) | aece7bcddec98566f | NO-GO (3 Blockers) |
| 2 | 2 | a9bdc060af2f35048 | NO-GO (3 Blockers) |
| 3 | 3 | a6de7c92b28783254 | NO-GO (1 Blocker) |
| 4 | 4 | a1da45e193a0234a0 | NO-GO (2 Blockers) |
| 5 | 5, with `<<-` | ab2e235cb148a3626 | NO-GO (1 Blocker) |
| 6 | 5, tab and ASCII fix | a78de9a5f226cb86d | NO-GO (1 Blocker) |
| 7 | 5, final text (hash above) | ac50b253d202f9bb1 | GO (0 Blockers) |

## Round 7 (final text): GO

Reviewer's words: "Verdict: GO. I found no way to hide a real force push from the push gates with revision 5. No Blocker and no Major findings." About 45 variants were run through `evaluateGates('Bash',{command})`; for every variant the cleaner changed, the command was also run under `bash -c` with a stub `git` first on PATH, and the stub never ran. Controls: the stub records a real push; the harmless case is allowed; `tests/force-push-inert-text.test.js` passed 4 of 4.

Accepted by the cleaner and inert under bash: tabs in the header; `n.md<<EOF`; paths `-x.md`, `~/x.md`, `../x.md`; TAGs `123`, `_`, `if`, `E_1`; `tee -a` and `tee >>` with a quoted TAG; blank lines after the terminator. Still denied (cleaner returns the text unchanged): a real push after the terminator on the next line, after `;`, after `&&`, after blank, space-only, NBSP or form-feed lines, after a backslash line, in a `#` comment; a push in the header; a terminator with a trailing space; no terminator; a TAG line in the body first; `tee -a -a`; a mismatched or unterminated quote on the TAG; no document extension; `<<-EOF`; a leading newline or space before `cat`; CRLF; DEL; an unquoted TAG with `$(...)` or backticks in the body. Sentinel and canonical retry consume the cleaned header-only text, and in every real-push variant the cleaner returned the original text, so both judge the full command.

Nits: `-x.md` and `cat -a n.md` are accepted though cat/tee would reject them as options (inert); a stale "Three adversarial rounds" comment (the code comment was fixed; the test-file comment still says three); the accepted limit is unchanged (a document written this way and run by a later, separate command is not caught).

## Earlier rounds and how each Blocker was resolved

- Round 1 (revision 1; the reviewer had no shell and read code only): `echo "..." | sh` hides a push; backslash-escaped quotes mismatch the splitter; the heredoc check used a deny-list of interpreters (`cat <<EOF | bash`, `source /dev/stdin <<EOF`); write-then-run. Resolved by an allow-list (revision 2).
- Round 2 (revision 2, verified with a stub git): an unquoted heredoc body expanded by the shell; a heredoc header hidden in an open quote; a quote in a `#` comment pairing across lines; `>&file`; write a document then execute it. Resolved in revision 3.
- Round 3 (revision 3): `printf -v 'a[$(..)]' 1`, `${x@P}`, `$[x]`: bash runs single-quoted text through a later expansion. Noted as pre-existing: `git -C status "push" --force` evades the raw gate regex without the cleaner. Resolved in revision 4.
- Round 4 (revision 4): carriage return and U+2028 inside quotes make JavaScript `.` pair quotes differently from bash; `printf -v` joins `'a[$'` and `'(...)'` fragments into an expansion. Conclusion: the one-pattern-per-spelling approach does not close the class. Resolved by dropping quoted-text cleaning for echo, printf, git commit and gh entirely (revision 5).
- Round 5: `<<-` with a tab-indented terminator ends the heredoc earlier in bash than an exact match does. Resolved by not supporting `<<-`.
- Round 6: NBSP, VT, FF or BOM after `<<` makes JavaScript `\s` and bash disagree on the tag. Resolved by accepting printable ASCII, tab and newline only, and `[ \t]` instead of `\s`.

Regression tests for every shape above are in `tests/force-push-inert-text.test.js`.

Verdict: GO

## Revision 6 round 8 (run ad688e39bce489c74, read the text with hash ba1dc431...; an earlier round-8 run a18382c7d4ba51874 read the first revision 6 text)

Verdict GO, 0 Blockers; no way found to hide a push in the accepted shape. Majors, with outcome:
1. Write-then-run is a new route (a document written now, run later). Doc now says so under Scope of relief. Accepted; the gap is not closed.
2. Allowlist rationale inconsistent (`.txt`, `.log` as runnable as `.yml`). Fixed in code and doc: `.md` only; tests cover `.txt .log .rst .sh .py .yml .json .html .csv`.
3. Goal overclaims: `protected-branch-push`, shared-tree push gates and `on-demand-careful-mode` still match. Doc now names the relieved gates. Follow-up left open.
4. Stamp stale after revision 6. Re-reviewed; this report and the readiness report carry the final hashes.
5. Test gaps. Added `.MD`, dash-leading path and non-document extensions; no test for `protected-branch-push`.
Earlier round-8 run a18382c7d4ba51874 (GO) raised the exported-function, startup-file and writable-PATH gaps; the code now also checks `CLAUDE_ENV_FILE`, `ZDOTDIR`, `SHELLOPTS`, and the doc states that rc-file functions and writable absolute PATH entries are not seen. Neither reviewer ran bash experiments.
