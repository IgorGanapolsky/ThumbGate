# Rule-Pack Share Spec
Version: v0.1.0 — 2026-12-21

Pattern adapted from Delta's public "share agents instead of diffs"
framing (delta.dev, read 2026-12-21). ThumbGate's unit of sharing is
not the agent or the diff — it is the governed rule pack: the lessons
one team's thumbs produced, portable to the next team.

## Pack format (spec, not yet implemented)

A rule pack is a versioned JSON document:

```json
{
  "pack": "no-prod-writes",
  "version": "1.0.0",
  "rules": [
    {
      "gateId": "tg-sec-persistence",
      "decision": "deny",
      "pattern": "<tool-call pattern, no secrets, no absolute paths>",
      "evidence": { "thumbsDown": 3, "thumbsUp": 0, "holdoutHitRate": null },
      "provenance": "draft | governed",
      "approvedBy": "<human who approved, required when governed>"
    }
  ]
}
```

## Rules of the road

1. **Draft by default.** An imported pack lands as draft rules. Only a
   human's explicit yes promotes a rule to governed/enforced — an
   agent can never promote its own or an imported rule.
2. **Positives never relax safety.** No pack, however trusted, lifts
   secret-exfiltration, force-push, prod, or persistence floors.
3. **Evidence travels with the rule.** Counts and holdout results are
   part of the pack; a rule with no evidence is labeled as such.
4. **No private data in packs.** Patterns only: no transcripts, no
   secrets, no home paths, no customer identifiers. Export runs the
   same redaction as Gate Blame.
5. **Versioned and reversible.** Import is idempotent by pack+version;
   retiring a pack flags its rules, never deletes history.

## Pricing truth

Free CLI stays free. Pro $19/mo or $149/yr, Team $24/seat/mo.
Team pilot is request-only; no public pilot price. Rule-pack sharing
is a Team-shaped capability in this spec — that is a plan, not a
shipped feature, and copy must say so until it ships.
