---
title: Agent Coordination Board
updated: 2026-11-29
owner: Igor
tags:
  - coordination
  - agents
  - thumbgate
---

This board records current workstream status and coordination context for ThumbGate agents.

Related notes: [[decision-log]] · [[thumbgate-board-loop]]

| Workstream | Owner | Status | Last verified | Next step | Blocked on |
|---|---|---|---|---|---|
| aplus-loop (canonical) | Igor | Public since 29 Nov 2026, v1.3.0, 0 stars 0 forks | 29 Nov | accuracy pass and probe runner pending | full-file rewrites fail, new-file writes work |
| aplus-loop-framework | Igor | ARCHIVED 29 Nov 2026, read-only, description points to canonical repo, never promoted or linked | 29 Nov | none | none |
| aplus-loop calibration rule | Igor | Hard rule: no Ralph Loop or pstack comparisons framed as equivalence or fame, no status claims, copy may claim a gap only | 29 Nov | enforce in every draft | none |
| provenance-kit | AGENT | Scrub committed at 8f60d5d, zero product-name matches verified, LICENSE intentionally left as Copyright (c) 2026 Igor Ganapolsky | 29 Nov | fix request-failed message when no endpoint set, amend README failure sentence | full-file rewrite fails |
| ThumbGate Claude Code hook | AGENT | Verified in scripts/hook-pre-tool-use.js: DENY exits 0 with JSON permissionDecision deny, does not exit 1, no updatedInput | 29 Nov | document safe-mode limitation in docs/host-compatibility.md, still unverified inside live Claude Code | none |
| Donovan Patterson ledger swap | Igor | Accepted swap terms and corrected the VM boundary, then sent signed synthetic ledger and public key for 1.55.0, head hash dbd9e777878d95a1973f7cc51d09ff49325ebdd75237b6f70ab7dfdf6711aeb1 | 29 Nov | await his Eyro export, seal and public key, test privately with one week to respond | none |
| TikTok clip | AGENT | Live at tiktok.com/@thumbgate/video/7713316448805997854, 114 views 0 likes 0 comments | 29 Nov | next clip: agent about to commit .env and push keys, deny fires before commit | none |
| Udemy course | Igor | Live, Free-Public, 5 enrollments this month, affidavit receipt confirmed 28 Nov 6:28am ET, receipt only not acceptance | 29 Nov | none, do not resubmit per Igor | none |
| Coordination layer | AGENT | Google Drive board holds all workstreams, this file mirrors it so Obsidian and Claude see one record | 29 Nov | keep both in sync | none |

## How to use

Any agent reads this before starting and updates its own row when it starts or finishes.

## Privacy

No passwords, card data, private personal info, or revenue figures.
