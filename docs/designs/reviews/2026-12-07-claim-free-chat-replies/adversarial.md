---
review: adversarial
reviewer: egm-design
doc: docs/designs/2026-12-07-claim-free-chat-replies.md
doc_sha256: 2c1fb7675f3e0427c03e1163c6779493ba581edef97821532baba7832f6dfa44
reviewer_run: subagent:a7164df21ab21540a
verdict: GO
blockers: 0
---

# Adversarial review (Goldfish, design critic)

Persona `vendor/elephant-goldfish-model/agents/design_critic.md`, standard `resources/document_standards/feature-spec-standard.md`. Each round is a new subagent with no conversation history, given only the doc, the persona, the standard and the repository files the doc names. The front matter records the latest finished round (draft 13). Earlier rounds are summarised below with how each finding was resolved. Reviewer wording is condensed, not changed in meaning.

## Rounds 1 to 6 (drafts 1 to 7)

Six rounds moved the design from a deny-list of claim words to a word allowlist to the final closed list of 34 phrases. Findings fixed in code, tests and doc: hidden Unicode characters; a name slot that let approvals through ("Thanks, Approved"); approval words on the list; NFKC normalisation that checked a different string from the one sent; casing as a free channel; routing keys and values as a data channel; a loose tool-name regex (substring server match, mail tools); key names and non-string values; nested keys; and exempt lines evicting block history (fixed with a separate `exempt.log`). Round 6 returned GO on draft 7.

## Draft 8 (subagent af16fcd602f81763a): GO

No bypass. One Major: the doc said `outbound-chat-send` still warns on an MCP chat call; it does not (shell-style pattern). Fixed in draft 9. Nits fixed: the reports pointer, the `exempt.log` body extraction for nested and markdown bodies, the real-world id coverage (1:1 Teams ids, Slack names) listed in accepted trade-offs.

## Draft 9 (subagent a8e21b39272734f82): NO-GO, resolved

Claimed a Blocker: `outbound-email-send` matches `send_message` tool names. The author ran the tests (they send `mcp__teams__send_message` through `bin/cli.js gate-check` and are allowed) and the draft 11 reviewer confirmed the reason: that gate is downgraded to a warning in the default posture. Other findings fixed: the kill switch `THUMBGATE_ACK_EXEMPT=0` was added with a test; the audit trail is documented as not tamper-resistant; the owner-acceptance residual is recorded.

## Draft 11 (subagent ab97ea72e683566ed): NO-GO, resolved

No bypass; the doc's explanation of the email gate was wrong. Fixed in draft 12: the email gate matches `send_message` names, warns in the default posture and denies in strict mode. The `teams-mail` server residual and the 8 to 9 bit estimate were added.

## Draft 12 (subagent a3726279fcb5efac4): NO-GO, resolved

No bypass. Majors: the timeout fallback also denies `send_message` names (the email gate is in the catastrophic set) and the term "never-unblockable floor" contradicted the email claim. Fixed in draft 13: the third path is documented, the term is rewritten, and the tests pin `THUMBGATE_HOOK_BUDGET_MS`.

## Draft 13 (subagent a7164df21ab21540a): GO

No bypass of the closed-phrase exemption (Unicode folding, trailing newline, doubled underscore server names, duplicate or non-string keys, nested objects, `__proto__` all fail closed). Scope was the design's own claims; the email gate's handling of chat tools is out of scope and listed as accepted. Majors were about precision of the "what still blocks" text (strict mode plus a timeout denies every non-read-only call, and those claims rest on a code reading rather than tests); they are recorded as accepted trade-offs and do not open a bypass. Nits (a numeric-id passing case, the single-use admin override path, the Cursor fallback path) are recorded.

Verdict: GO
