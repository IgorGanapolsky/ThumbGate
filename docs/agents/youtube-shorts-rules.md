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

## Manifest fields

`title`, `description`, `pinnedComment`, `hookCaption`, `hookAtSec` (1 or less), `captions`, `visual`, `phoneWidthScreenshot`, `durationSec` (60 or less).

## Daily loop

Research what is trending, publish one Short, pin the comment, read views and subscribers, unlist off-brand flops, email Igor only when numbers rise. Upload route and playbook: the `thumbgate-youtube-shorts` skill and `/mnt/project-files/youtube-redesign/playbook.md`.
