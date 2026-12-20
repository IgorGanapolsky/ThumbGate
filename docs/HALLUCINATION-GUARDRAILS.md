# Hallucination guardrails

Version: v1.0.0 — 2026-12-20
Source: Anthropic, *Reduce hallucinations* (platform.claude.com/docs/en/test-and-evaluate/strengthen-guardrails/reduce-hallucinations).
Code: `scripts/hallucination-guardrails.js` · Tests: `tests/hallucination-guardrails.test.js`

## Audit (2026-12-20)

Existing: `hallucination-detector.js` decomposes deployment/test/merge/publish
claims and checks evidence types; claim-gate rules block unsupported done-claims.
Gaps vs Anthropic: no evidence-tier enforcement in code, "I don't know" not an
explicit passing state, no citation-or-retract check, no quote-first rule for
long documents, no best-of-N inconsistency check, no external-knowledge
restriction flag.

## Rules

| Anthropic technique | ThumbGate implementation |
|---|---|
| Allow "I don't know" | `Unknown` tier / unknown phrasing always passes, never penalized |
| Direct quotes, long docs (>20k tokens) | `longDocument` requires a verbatim `quote` citation on Verified claims |
| Verify with citations | Verified requires ≥1 citation; `verifyWithCitations` retracts claims whose quote is absent from the source |
| Chain-of-thought verification | `guardrailPrompt` directs reviewing summarized thinking when an answer looks wrong |
| Best-of-N | `bestOfN` flags $/% tokens that disagree across runs |
| Iterative refinement | Re-run `checkClaims` on the revised draft; retract list must be empty before send |
| External-knowledge restriction | `externalKnowledgeRestricted` blocks uncited factual claims |

## Evidence tiers (extends Verified/Reported/Expected)

- **Verified** — direct tool/source result in this session; citation required. Only tier stated as fact.
- **Reported** — subagent/handoff/third party said it; attribution required, never presented as own observation.
- **Expected** — prediction; must hedge (should/likely/expected), never certainty.
- **Unknown** — "I don't know / not checked / can't verify"; always allowed. Filling an Unknown with a guess is the failure this prevents.

Techniques reduce, never eliminate, hallucinations: validate critical claims
(money, sends, production state) on the real surface before acting.
