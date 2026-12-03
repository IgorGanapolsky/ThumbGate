---
review: comprehension
reviewer: egm-comprehension
doc: docs/designs/2026-12-03-cloud-metadata-ssrf.md
doc_sha256: 6a18f0df5f3e851dc527b913b257eaf6cfecf933f78307eec75a3d9d16f08e65
reviewer_run: subagent:abc716da06497514f
verdict: GO
blockers: 0
---

# Comprehension review round 2 (draft 5): GO, 0 blockers. The reader paraphrased every section correctly.
Major: say plainly what the agent sees on a curl and merge the two deny-network-egress paragraphs. Nits: define the
host's view, first-block activation and base tool name; drop review-round names; say what happens under 20 fires;
rewrap one line. Resolution: all addressed in draft 6.

# Comprehension review (Goldfish), round 1 on draft 1

Verdict: GO, no blockers. Every section can be paraphrased.

Major
- M1. Show what the agent sees: sample warning and sample block.
- M2. State the recovery path when blocked (unblock/override).
- M3. Say what severity changes; give a per-kind table (kind, example, severity, default behaviour); severity of a
  path-only hit.
- M4. Engine-wiring paragraph opaque: explain the deny-shaped finding is demoted to a counted warning by the hard floor
  unless gateBlocks says block; what evaluateRepeatedMistakeGates is.
- M5. Define law 12.
- M6. Configuration precedence and formats (METADATA_CHECK=0 vs strict; HARD_BLOCK_GATES format; where read).
- M7. Define "docs URLs"/"public hostname"; dotted quads quiet only outside metadata/link-local.
- M8. Say every host is decoded first then classified; encoded-ip is the extra signal for other addresses; why 2^24.
- M9. Tool-selection rule vague; browser-navigation tools in or out.

Nit
- N1 name providers; N2 define output fields; N3 host/path token shape; N4 overlap with deny-network-egress;
  N5 fail-open stated; N6 measurable promotion criterion; N7 why test:feedback-reward; N8 diagnostics case is high
  severity so blocks under opt-in.

Resolution: see draft 2.
