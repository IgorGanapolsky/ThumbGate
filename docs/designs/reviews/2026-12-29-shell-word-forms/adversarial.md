---
review: adversarial
reviewer: egm-design
doc: docs/designs/2026-12-29-shell-word-forms.md
doc_sha256: 38e577b0322b48e98723d012076e6337da90b3ef2035e40b642afe97800f6c74
reviewer_run: a5f31307bcfffc3ad
verdict: GO
blockers: 0
---

# Adversarial review (static reading of scripts/security-baseline.js; nothing was run)

Earlier rounds (runs aee2b00e19cafb3a2, ab97433dea8f05b54, a3df6a837e3ba2960) said NO-GO: drafts that changed the
existing loop, assignment and word readers could drop a finding made today, or judged a single command without its
pipeline neighbors. The design was narrowed to one added reading of the command. This review is of that text.

## Blockers

None.

## Major, and how each was resolved

1. "Readings are only added" was not guaranteed: a second analysis placed inside the field loop could throw and skip
   the secret scan; item 4 could drain the shared brace budget. Resolved: the second analysis runs after the whole
   loop, in its own try/catch with a catastrophic-tier ask; item 4 has its own budget.
2. Skipping the second pass on any deny was wrong, since a non-catastrophic deny can be demoted or removed later.
   Resolved: skipped only when a catastrophic-tier deny exists.
3. Unclear which export and loop values are expanded, and `$HOME/...` stayed open. Resolved: the character rule is
   stated for both, and a leading `$HOME` or `${HOME}` counts as `~`.

## Nits, and how each was resolved

- Which assignment forms count for "once and to nothing": listed.
- New context fields: `cwd`, `home`, `env`, `rawCommand` are named.
- Leading-assignment exemption is decided in `pushWord`: stated.
- `[[ ]]` and `case` under item 4, and heredoc, install-script and git-hook text: added to Known limits.
- Failed expansion leaves the item as written: stated.
- Tests for `local`, `readonly`, `${E}`, backticks, `$(true)`, quoted and heredoc text: added.
- Latency: stated under Risks.
