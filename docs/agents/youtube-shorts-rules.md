# YouTube Shorts rules (@thumbgateai)

Set 2026-12-16 after a channel audit: 42 videos, 2 subscribers. The one Short that worked ("AI agent tries git push --force. ThumbGate blocks it.") had 57 views; every other ThumbGate Short had 0 to 1.

## Rules

1. ThumbGate only. No Dayglass or other products on this channel.
2. Lead Frame 0 (0.0s–1.0s) with the real near-disaster hook (e.g., "My AI agent tried to leak my .env file (blocked in 18ms)"), never dry-run/changelog framing ("32 sample commands, nothing executed"). Show a real live `thumbgate gate-check` interception, a thumbs-down learning-loop payoff ("The guardrail that learns your rules from your thumbs-downs"), and a `thumbgate.ai` card at the end. Keep Shorts tight (15 to 30 seconds).
3. Enforce the 9:16 mobile safe zone: keep all badges, logos, hooks, terminals, and captions strictly inside `top >= 15%`, `bottom <= 75%`, `right <= 85%` (clearing YouTube Shorts top controls, bottom title, and right-rail buttons), fill `>= 55%` of the safe vertical frame with `>= 32px` terminal text and `>= 52px` hook text, burn in captions, and include voiceover + punchy SFX normalized to `-14 LUFS`. Every description and pinned comment needs a `https://thumbgate.ai` link.
4. Check the published Short at phone width before calling it done.
5. Describe ThumbGate only as the released npm build behaves.
6. Never delete a flop. Unlist off-brand or near-duplicate videos one at a time.
7. Run `node scripts/short-publish-check.js manifest.json` before publishing. Exit 1 means do not publish.
8. For 16:9 long-form demos (such as the pinned Claude Code setup video), render mobile-readable thumbnails with `python3 scripts/render-demo-video/render-youtube-thumbnail.py --preset reset-hard --out <png>` (`commandFontPx >= 72`, `verdictFontPx >= 110`, WCAG contrast `>= 7.0`, verified at `320x180` phone preview) and pass `node scripts/youtube-thumbnail-check.js <manifest.json>` — which also blocks title-vs-opening-slide duration mismatches (e.g. `(3 min)` vs `"About five minutes."`) and auto-caption ASR garbles (`"clawed code"` → `"Claude Code"`).

## Manifest fields

`title`, `description`, `pinnedComment`, `hookCaption`, `hookAtSec` (1 or less), `captions`, `visual`, `phoneWidthScreenshot`, `durationSec` (60 or less).

## Daily loop

Cadence cap: **2–3 uploads per week max** (never batch-dump Shorts). Wait 48–72 hours after each upload, read retention (Viewed vs. Swiped Away and Average Percentage Viewed) in YouTube Studio, and iterate on the exact second viewers drop. Use a real human voice recording (`--voice-file`) instead of synthetic TTS. Unlist off-brand or near-duplicate flops (never delete) so the channel stays tight (3–5 high-signal public Shorts + 1 real 3–5 min live founder demo). Email Igor only when numbers rise. Upload route and playbook: the `thumbgate-youtube-shorts` skill and `/mnt/project-files/youtube-redesign/playbook.md`.
