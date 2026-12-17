---
"thumbgate": patch
---

Add 3x mobile-readable 16:9 YouTube thumbnail renderer (`scripts/render-demo-video/render-youtube-thumbnail.py`) and QA preflight validator (`scripts/youtube-thumbnail-check.js`) enforcing mobile squint-test legibility (`1280x720`, `commandFontPx >= 72`, `verdictFontPx >= 110`, contrast `>= 7.0`), title-vs-opening-slide duration parity, and caption ASR hygiene (`Claude Code` / `ThumbGate`).
