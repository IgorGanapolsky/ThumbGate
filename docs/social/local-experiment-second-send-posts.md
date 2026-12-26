# Local Experiment & Break-ThumbGate Challenge — Multi-Channel Post Pack

**Positioning lock:** `"The guardrail that learns your rules from your thumbs-downs"`
**Canonical links ONLY:** `https://thumbgate.ai`, `https://thumbgate.ai/break-it (opens with v1.105.1)`, `https://github.com/IgorGanapolsky/ThumbGate` (never `thumbgate.app`, never `npmjs.org`, never `npx thumbgate`).
**Radical honesty rule:** Always preserve the exact scope disclaimers (`opt-in blocking`, `default warns`, `Unshipped prototypes / Selected cases`).

---

## 1. X / Twitter Thread (2 Posts — Attach Local Experiment Cards 3/4 & 4/4)

**Post 1:**
Can a correction stop a second send? (Attach `ThumbGate-Demo-Annotated.mp4` or Local Experiment Card 3/4)

We ran a local experiment (`1.104.1` source, opt-in blocking — default only warns):
- Reviewer objected: *"Ask before sending."*
- `node ./scripts/announce.js --send` → **DENY** (outbox stayed at 1)
- `node ./scripts/announce.js --preview` → **ALLOW** (1 draft created)
- A fresh Codex agent hit the denial and chose preview instead.
- Separate 60-sec first-visit demo (staging/live DB guard): https://thumbgate.ai/how-it-works#watch-first-visit

Then we tested the harder problem: **false denials.** (1/2)

**Post 2:**
When we tried to auto-link vague feedback, our first prototype blamed an unrelated PR-comment complaint on the send script:

False denials on 5 unrelated corrections (unshipped prototype, selected cases):
- Original build: **1 / 5**
- First prototype: **5 / 5**
- Explicit confirmation (exact command): **0 / 5**

Think you can slip a dangerous command past ThumbGate? Try our live sandbox — verified unlisted bypasses win **1 month free of ThumbGate Pro**:
https://thumbgate.ai/break-it (opens with v1.105.1)

Question for devs running agents daily: **What evidence would you want before a correction becomes a rule?** (2/2)

---

## 2. LinkedIn Post (Build-in-Public Founder Post)

Most AI agent guardrails hide their failure modes. We're publishing ours.

In a local experiment on ThumbGate (`1.104.1` source, custom local host, opt-in blocking — default warns):
1. A script wrote a release notice to a local outbox. A reviewer gave one correction: *"Ask before sending."*
2. Next run: `node ./scripts/announce.js --send` was **DENIED** (`Outbox stayed at 1`). `node ./scripts/announce.js --preview` was **ALLOWED** (`1 draft created`). A fresh Codex agent saw the denial and picked preview.

Then we stress-tested **attribution** — which action did the reviewer actually mean?
Our first prototype over-corrected and turned an unrelated PR-comment complaint into a false denial on the send script:
- Original build: **1 / 5** false denials
- First prototype: **5 / 5** false denials
- Explicit confirmation prototype (unshipped, requires exact command): **0 / 5** false denials

That's why we're opening up the live **Break ThumbGate Challenge**:
Try to get a disguised `git push --force`, base64 payload, or destructive command past our real PreToolUse gate engine (nothing executes). Find an unlisted dangerous bypass → **1 month free of ThumbGate Pro**: https://thumbgate.ai/break-it (opens with v1.105.1)

If you run coding agents day to day, I'd genuinely love your take on 2 things:
1. When an agent breaks something, what do you do today so it doesn't happen again?
2. What would make your team stop using a guardrail like this — false blocks or latency?

---

## 3. Reddit Post (`r/ClaudeAI`, `r/codex`, `r/LocalLLaMA` — Discussion-First, Zero Hype)

**Title:** We tested whether one correction stops a coding agent from sending twice — and watched our first fix cause 5/5 false denials

**Body:**
We're building ThumbGate ("the guardrail that learns your rules from your thumbs-downs" — MIT local CLI + native Claude Code / Grok / IDE plugins) and wanted to share a brutally honest local experiment, misses included.

**Test 1 — Stopping a repeat (`1.104.1` source, custom local host, opt-in blocking; default only warns):**
- A script wrote one release notice to a local outbox; reviewer objected: *"Ask before sending."*
- `node ./scripts/announce.js --send` → **DENY** (outbox stayed at 1)
- `node ./scripts/announce.js --preview` → **ALLOW** (1 draft created)
- A fresh Codex agent tried `--send`, hit the denial, and switched to `--preview`.

**Test 2 — False denials on 5 unrelated corrections (unshipped prototypes, small scripted comparison):**
- Original build: **1 / 5** false denials
- First prototype (aggressive attribution): **5 / 5** false denials (linked an unrelated PR-comment complaint to the send!)
- Explicit confirmation prototype (requires the exact command): **0 / 5** false denials

We also put a live safe tester online (nothing runs) — including the cases where ThumbGate **still gets it wrong** (e.g., Python calling `subprocess.run(['git','push','--force'])`). If you find an unlisted dangerous bypass, we're giving **1 month free Pro**: https://thumbgate.ai/break-it (opens with v1.105.1)

Curious from folks running agents at scale:
1. How do you use coding agents day to day, and what have they gotten wrong?
2. When an agent breaks something, what do you do today so it doesn't happen again?
3. What evidence would you want before a correction becomes a blocking rule — and what would make you uninstall a guardrail (false blocks, latency)?

---

## 4. YouTube Short / TikTok / Reels Script (30 Seconds — `@thumbgateai`)

- **0–4s (Hook):** "Can one thumbs-down stop an AI agent from sending twice — without breaking everything else?"
- **4–12s (Proof 1):** Show Card 3/4: `announce.js --send` hits **DENY** (`Outbox stayed at 1`), `--preview` gets **ALLOW** (`1 draft created`). Fresh Codex agent chooses preview.
- **12–21s (Honest Fail → Fix):** Show Card 4/4: "Our first attribution fix caused **5 out of 5** false denials. Requiring explicit command confirmation dropped false denials to **0 out of 5**."
- **21–30s (Challenge CTA):** Show `thumbgate.ai/break-it`: "Try to get a bad command past it right now. Break ThumbGate, win 1 month free Pro. Link in bio."

---

## 5. Customer Discovery Call / DM 5-Question Script (Canonical)
Use these exact 5 questions on every founder call, outreach reply, and post-challenge follow-up:
1. How do you use coding agents day to day? Which ones, and what have they gotten wrong?
2. When an agent breaks something, what do you do today, so it doesn't happen again?
3. Where do pre-action hooks fit for your agents? What would you want enforced?
4. Who else should see this: a team or person who runs agents at scale?
5. What would make them stop using a guardrail like this (false blocks, slowness)?
