---
review: readiness
reviewer: egm-implementation-readiness
doc: docs/designs/2026-12-03-cloud-metadata-ssrf.md
doc_sha256: 6e9535a9282445c8f8b705a91735adf395d760ee84a16a8e6da7371c2c52ff03
reviewer_run: subagent:a1c8b9150521b6202
verdict: GO
blockers: 0
---

# Readiness review (Goldfish), final pass on draft 14: GO, 0 blockers

Earlier passes on drafts 7-14 were NO-GO; each finding was fixed in code and test before the next pass: dropped
URLs from command splitting (removed; the whole command is read), `"$(curl ...)"`, quotes across lines and `$'...'`,
wrapper flag values, padding past the cap, exponential and quadratic regexes (wrapper loop bounded, heredoc check
precomputed, URL stripping capped), `host:80` fetch values, and heredoc targets. This pass checked warn-only counting,
gateBlocks, the hand-off, head+tail caps and timing (no super-linear path). Majors fixed after it, in code: a
here-string (`<<<`) read as a heredoc, `| sudo -u root bash` after `tee`, and an unterminated heredoc body (now read).
