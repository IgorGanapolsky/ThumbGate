---
review: adversarial
reviewer: egm-design
doc: docs/designs/2026-12-24-release-1-105-0-gates-and-publish.md
doc_sha256: 29c1e8b2d752fb27c739f6e8aa8bf70933ac92f8e88c3a81c368bbdc6ea7757b
reviewer_run: a2dbaf520749a00ca
verdict: GO
blockers: 0
---

# Adversarial review

Five fresh critics read five drafts. The first four said NO-GO. After the third, the change was narrowed instead of extended, as the review rules ask. The fifth critic read the narrowed draft and said GO. Each critic worked by reading code and ran nothing.

## Fifth review (the verdict above)

**Blockers:** none.

**Major**

1. The fix for a stray `%` in a web address left the whole part undecoded. A percent-encoded key plus a stray `%` would no longer be seen, where Claude Code used to ask. *Resolved:* each escape is now decoded on its own, with a test that hides a key this way.

**Nits**

1. The goal about overrides left out the four checking limits. *Resolved.*
2. The block-log sentence was not exact for warn mode. *Resolved.*
3. "Very long or deeply nested" left out other commands that ThumbGate cannot finish reading. *Resolved.*
4. The message for a guard finding advised a shorter command. *Resolved:* it now says only the person can do it.

**Not verified by the critic, checked by the author:** `selfProtectReason` and its patterns are identical to tag `v1.104.1` (compared as text). The related tests pass. The baseline adds under 0.1 seconds on commands up to 48,000 characters. The engine takes about 35 seconds at that length, the same as on main; this is tracked separately.

## Earlier reviews

**First (run ae716b9c570bbae1b, NO-GO, 1 Blocker).**

- Blocker: in Pax and Kiro, a person's override of the new baseline denials was reported as granted and then ignored. *Resolved:* overrides now apply.
- Major: nesting and padding hid a command, because "could not check" was only an ask. *Resolved:* blocked.
- Major: the text on baseline crashes was wrong. *Resolved.*
- Major: plain `thumbgate uninstall` was already denied. *Resolved* in the text.
- Major: Freehand and Hermes keep the hole. *Accepted* and stated under Non-Goals.
- Major: Pax's code mode is not covered. *Accepted* and stated under Non-Goals; tracked as an urgent bug.
- Major: another internal function also releases holds. *Accepted* and stated under Non-Goals.
- Nits: message matching, `find` counted as a change, no margin in the wait, a differing workflow artifact, a stale comment. *Resolved* or stated.

**Second (run af1d105e8fcc5a6cc, NO-GO, 2 Blockers).**

- Blocker: three harmless findings in front of a hidden command pushed its name out of the message. *Resolved:* the decision reads every finding.
- Blocker: an escape inside a code-mode string hid the command. *Resolved* by removing the code-mode check from this change.
- Major: warn mode let unchecked commands through. *Resolved.*
- Major: overriding one engine rule also skipped ThumbGate's guard. *Resolved:* an engine deny is final in Pax and Kiro.
- Nits: a missing step in the comparison with Claude Code, and test gaps. *Resolved.*

**Third (run af1fa213526296891, NO-GO, 1 Blocker).**

- Blocker: the goal "a command ThumbGate could not fully check is blocked" was false. *Resolved:* the goal names `ALWAYS_BLOCKED`, and the open forms are listed.
- Major: overriding an engine rule dropped every other baseline denial. *Resolved,* as above.
- Major: other names for the CLI, inline code with an argument list, and full-path commands against the Kiro rule are open. *Accepted* and stated.
- Major: `THUMBGATE_HOTFIX_BYPASS=1` is an exception. *Resolved* in the text.

**Fourth (run a0a94d0fcf9a394cd, NO-GO, 3 Blockers).**

- Blocker: the code-mode pattern could hang on a long row of dashes. *Resolved:* the pattern was removed.
- Blocker: `thumbgate gates off all` is not a real command. *Resolved* in the text.
- Blocker: the text said a second denial always stands; an exact allow-once skips it. *Resolved* in the text.
- Major: the chat override hint does not work in Pax. *Accepted* and stated.
- Major: a web address with a stray `%` was blocked. *Resolved.*
