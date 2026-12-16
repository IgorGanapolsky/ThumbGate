# YouTube Shorts rules (@thumbgateai)

Set 2026-12-16 after a channel audit: 42 videos, 2 subscribers. The one Short that worked ("AI agent tries git push --force. ThumbGate blocks it.") had 57 views; every other ThumbGate Short had 0 to 1.

## Rules

1. ThumbGate only. No Dayglass, real estate or other products on this channel.
2. Series format "Agent Mistake #N": the mistake in plain words as on-screen text within the first second, real output of the released build (`npx thumbgate decision-check`, nothing executed), a payoff line, a thumbgate.ai card at the end. 20 to 35 seconds.
3. Every video has a visual of the real output, burned-in captions and a CTA: a `https://thumbgate.ai` link in the description and in a pinned comment.
4. Check the published Short at phone width before calling it done.
5. Describe ThumbGate only as the released npm build behaves.
6. Never delete a flop. Unlist off-brand or near-duplicate videos one at a time.
7. Run `node scripts/short-publish-check.js manifest.json` before publishing. Exit 1 means do not publish.

## Manifest fields

`title`, `description`, `pinnedComment`, `hookCaption`, `hookAtSec` (1 or less), `captions`, `visual`, `phoneWidthScreenshot`, `durationSec` (60 or less).

## Daily loop

Research what is trending, publish one Short, pin the comment, read views and subscribers, unlist off-brand flops, email Igor only when numbers rise. Upload route and playbook: the `thumbgate-youtube-shorts` skill and `/mnt/project-files/youtube-redesign/playbook.md`.
