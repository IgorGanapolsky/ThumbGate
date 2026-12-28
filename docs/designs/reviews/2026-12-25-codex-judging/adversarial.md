---
review: adversarial
reviewer: egm-design
doc: docs/designs/2026-12-25-codex-judging.md
doc_sha256: 56459ad69d5c3c84d2ef16cc93c19d6c885e4260381d324dda6ba827f9a3f74d
reviewer_run: adea4f6966f059c0a
verdict: GO
blockers: 0
---

# Adversarial review (third round, fresh reviewer)

The reviewer read the code and ran nothing. No Blocker found.

## Findings and how each was resolved

*   **Major 1: some calls that were refused now pass, and the document did not say so.** The secret scanner now reads a patch's added lines, not the whole patch, so a key on a removed or context line is no longer refused, and a key written under `~/.thumbgate/secrets` or `~/.config/thumbgate` takes the safe-storage exemption (`scripts/secret-scanner.js`). The reviewer rated it Major because no new secret lands outside safe storage and another agent's edit behaves the same. Recorded under Accepted trade-offs.
*   **Major 2: the Delivery section understated the launcher gap.** The repair at MCP server start also writes commands naming the launcher, and `wireCodexHooks` does not install it, so more than a source checkout can be affected if this change were released alone. The `PreToolUse` entry it writes goes to `config.json`, which Codex does not read, so no gate is lost; the auto-capture entry and status line can point at a missing launcher. Delivery section corrected. This change does not bump the version, so it does not publish on its own.
*   **Nit 1: a combined edit whose first file is in safe storage skips the secret scan for later files** for direct engine callers. Recorded under Accepted trade-offs.
*   **Nit 2: a per-file patch text drops `*** Begin Patch`,** so a rule that includes that line no longer matches through the gate check. Recorded.
*   **Nit 3: an indented header-like context line makes a one-file patch count as several,** so it cannot be overridden. Recorded.
*   **Nit 4: the guide's old example matched only `Bash`.** The second change's guide matches `.*`.

## Earlier rounds

*   Round 1 (run a13eba042374cbb2f), NO-GO. Blocker: overriding one file's refusal released the whole patch, including an edit to the hook files. Fixed: a patch of several files is never released by an override. Majors: `${CODEX_HOME:-…}` spelling and `cd … && apply_patch` were not refused. Both fixed, with tests. Nit: the time-budget claim was wrong. Corrected.
*   Round 2 (run a41cd1f8ffef0635a), NO-GO. Blocker: content rules stopped seeing Codex patches. Fixed: the converted call carries `patch_text`, which the engine matches, with a test. Major: lines after an indented header-like line left the real file. Fixed, with a test. Nit: `applypatch` heredocs were not parsed. Fixed.
