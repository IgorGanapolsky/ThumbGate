# thumbgate.ai A+ copy — competitive conversion rewrite spec

Version: v1.0.0 — 2026-12-20

Scope: copy + structure spec for `/`, `/pricing`, `/compare`, `/how-it-works`.
PR-only. No prices change here; canonical pricing stays Free $0 / Pro $19/mo
or $149/yr / Team $24/user/mo (2-seat min) after 14-day trial.

## Truth constraints (non-negotiable)

- External release truth: **npm `thumbgate@1.93.0`**. Never imply a newer
  npm version is installable from the registry.
- **PreToolUse hooks enforce** (allow / warn / deny before a tool call runs).
- **Thompson/Bayes routes only** — reliability scoring for checks/lessons.
  It never blocks a command. No copy may claim otherwise.
- Learned checks **warn by default**; strict mode denies. Reworded
  equivalents are not guaranteed caught. Say so where claims are made.
- Host naming: **Grok Build**, never "Cursor", in current copy.
- No invented logos, testimonials, star counts, or user numbers. Proof =
  runnable demo, audit docs, eval corpus, and receipts we can link.

## What to steal (Dec 2026 patterns)

- **Linear:** one promise, one CTA, product surface as hero visual; restraint;
  prices in plain server HTML; mobile CTA in first screen.
- **Vercel:** developer-direct language; each section a self-contained story
  with its own visual; proof immediately under hero; consistent CTA wording
  everywhere (their plan/table CTA drift is the anti-pattern).
- **Resend:** hero is the literal product call — for us, a terminal showing
  a denied command beats any screenshot; docs-grade precision, one voice
  across homepage, pricing, and docs.
- **Mem0:** category naming up front ("the memory layer"); SDK/install
  snippet in hero; compose-don't-replace framing vs. adjacent tools.
- **Langfuse:** open-source credibility, self-host story, observability
  receipts (traces/evals) as proof; community numbers only when verifiable.

## Homepage `/`

### Hero
- Eyebrow: `Local pre-action checks for AI coding agents`
- H1: **Any LLM. Any agent. Your rules, enforced.**
- Sub: "ThumbGate checks every command your coding agent proposes — Claude
  Code, Codex, Grok Build, or any host with a pre-tool hook — and allows,
  warns, or denies it before it runs. The guardrail that learns your rules
  from your thumbs-downs."
- Primary CTA (the only one above the fold): **Install free**
- Secondary text link: `See a command get denied ↓`
- Microproof line under CTA: `Free tier · MIT core · runs locally · npm thumbgate@1.93.0`

### Proof under hero (Resend move: show the call)
Terminal block, real output shape, no mock metrics:

```
$ agent proposes: git push --force origin main
✗ DENIED by ThumbGate — force-push to a protected branch.
  Rule: default-deny. Override requires explicit admin approval.
```

Under it, three receipt links: security baseline doc · eval corpus ·
"would it stop?" checker. No logo wall until logos are real.

### Sections (one story each, Vercel rhythm)
1. **The repeat mistake** — agent re-runs the command you corrected yesterday.
   Memory remembered; nothing enforced.
2. **How it works** — 3 steps: hook intercepts → checks match → allow/warn/deny.
   Link `/how-it-works`.
3. **Learns from 👎** — thumbs-down becomes a local check; warn first,
   strict denies; lessons are readable/auditable local files.
4. **Works with your stack** — Claude Code, Codex, Grok Build, any
   PreToolUse-capable host; compose with mem0/graphiti-style memory
   ("memory remembers, ThumbGate enforces" → `/compare`).
5. **Honest limits** — reworded equivalents not guaranteed; warn-by-default;
   npm@1.93.0 is the shipped artifact. (Trust section; Langfuse-style candor.)
6. **Pricing teaser** — Free $0 / Pro $19 / Team $24, one line each → `/pricing`.
7. **Final CTA** — same words as hero: **Install free**. No new verbs.

## `/pricing`
- H1: `Start free. Pay when the guardrail earns it.`
- Three cards, prices in server HTML, monthly/annual toggle with annual
  savings stated as a number, not a badge.
- Free card CTA: **Install free** (identical wording to hero).
- Pro/Team CTAs: `Start 14-day trial` — one verb, used in cards *and*
  comparison table (fix the Vercel drift anti-pattern).
- Comparison table: learned-check limits as numbers, hosts supported,
  strict mode, team rule sharing, support.
- FAQ under table: warn vs deny, local-only data, npm version truth,
  cancellation/refund terms linked, "what happens after trial".
- No pilot price, no diagnostic price, no public enterprise number.

## `/compare`
- H1: `Memory remembers. ThumbGate enforces.`
- Table by layer, not by bashing: Memory (mem0, cognee, graphiti,
  basic-memory, gbrain) / Knowledge base (logseq, AFFiNE, AppFlowy) /
  Enforcement (ThumbGate) — question each layer answers.
- Per-tool rows link the full analysis in
  `docs/compare/ai-memory-vs-enforcement.md`.
- Guardrail-tool rows only with claims verified from their own public pages;
  "not found" beats guessing.
- Closing: compose stack diagram + **Install free**.

## `/how-it-works`
- H1: `Checked before it runs.`
- Diagram: agent → PreToolUse hook → checks (default denies + learned) →
  allow/warn/deny → tool executes or doesn't.
- Fact-check box, verbatim intent: "Thompson/Bayesian scoring ranks check
  reliability (routing). It does not block commands. Only the PreToolUse
  decision does."
- Walkthrough: 👎 → lesson → check → warn → strict deny, with real file
  shapes; override path and its audit receipt.
- Host matrix: Claude Code / Codex / Grok Build / generic hook hosts,
  each row stating exactly what is enforced vs advisory on that host.

## Conversion rules (acceptance criteria)

1. One primary CTA site-wide: **Install free**, identical wording everywhere.
2. Hero passes 5-second test: category, audience (any LLM/agent), mechanism
   (enforced before execution) without scrolling, mobile included.
3. Proof (denied-command terminal + receipt links) directly under hero.
4. Every claim traceable to shipped npm@1.93.0 behavior or a linked doc;
   Thompson never described as blocking; Grok Build, never Cursor.
5. Prices in server HTML on `/pricing`; no retired prices anywhere.
6. No invented social proof. Empty logo wall > fake logo wall.
