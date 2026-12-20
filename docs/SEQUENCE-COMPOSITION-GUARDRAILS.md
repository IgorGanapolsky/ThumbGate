# Sequence Composition Guardrails
Version: v1.0.0 — 2026-12-20

Source: CrowdStrike Cyber Superintelligence Lab research
(https://www.crowdstrike.com/en-us/about-us/cyber-superintelligence-lab/research/),
read Dec 20, 2026. No contact made.

## Findings applied
1. **Request, Aggregate, Bypass** — per-request safety classifiers are
   structurally blind to harm emergent in composition: individually benign
   subtasks reassembled outside the observation boundary (9/10 categories).
   ThumbGate analog: per-tool-call PreToolUse gates miss
   read-secret → encode → network-send sequences.
2. **OpenClaw / LLM self-enforced security** — delegating enforcement to a
   system-prompt instruction fails (unauthenticated email → host code exec);
   the defense that worked was a check independent of the model.
   Hook-triggered sessions had no tool restrictions or exec approval.

## Control (`scripts/sequence-composition-guard.js`)
- Deterministic capability tagging per call (secret-read, encode,
  network-send, exec, persist, privilege, delete, recon). No model in path.
- Sliding 10-minute window; deny when the candidate call *completes* a
  dangerous composition (exfiltration, encoded-exfiltration,
  persistence-install, privilege-persistence); warn on recon-to-exec.
- Untrusted-source sessions (email/webhook/web/tool_result/document):
  exec/network/secret/persist/privilege/delete denied programmatically —
  prompt text is never the enforcement layer.
- False-positive guard: single benign calls and stale-window sequences pass.

## Not adopted
SafeMind decision models, LoRA supply-chain, GbVD refusal-oracle: hosted/
model-weight surfaces, $0 law + off ThumbGate's local gate path.
