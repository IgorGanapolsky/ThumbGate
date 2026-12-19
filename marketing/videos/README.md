# Explainer videos

Free tools only: headless Chromium (Playwright) draws each frame, ffmpeg encodes MP4. No screen recorder, no paid editor.

```bash
node marketing/videos/render.js <install-first-block|learns-across-sessions|grok-build-quickstart> <wide|tall> [outDir]
# wide = 1920x1080 (site, YouTube, X, LinkedIn); tall = 1080x1920 (Shorts, Reels, TikTok)
# --poster-only --at=<seconds> renders one frame to check layout
```

Outputs live in `public/media/explainers/` (served at `/media/explainers/`, not in the npm package).

## Where the terminal text comes from

Every terminal line in `scenes.js` was copied from a real run on 2026-12-12 in a clean sandbox (release 1.100.0, installed with `curl -fsSL https://thumbgate.ai/install.sh | sh`):
`thumbgate init`, `thumbgate capture --feedback=down ...` then `gate-check` in a second session (it prints "Recent mistakes ... do NOT repeat", so the video says warns), `gate-check` for `git push origin main` (denied by `protected-branch-push`), and `thumbgate decision-check`. The Monday "site goes down" lines are labelled as an illustrated example. The Grok install command is the one on /install#grok.

Rules: lessons you teach it warn, only default destructive gates block; free to start, Pro $19/mo (quote only what /pricing says); no version claims beyond the lines shown. Re-record when output changes.

## v2 (12 Dec 2026)

The site now ships v2: `scenes2.js` + `render2.js` (+ `tts.py`) render narrated, captioned videos (free Edge neural voice via `pip install edge-tts`; behind a TLS proxy set SSL_CERT_FILE). Output: `public/media/explainers/{hero-30s,claude-code-install,learns-across-sessions,grok-build-install}-{wide,tall}.mp4` plus `.en.vtt` captions. v1 (`scenes.js`, `render.js`) is kept for reference.

## v3 (16 Dec 2026): YouTube flagship, Shorts and demo
`scenes3.js` (+ `render2.js`, `tts_piper.py`) render the YouTube set into `public/media/youtube/`. Narration is the free offline Piper voice (`pip install piper-tts`, model `en_US-ryan-high` from huggingface.co/rhasspy/piper-voices): `PIPER_MODEL=/path/en_US-ryan-high.onnx [FPS=15] node marketing/videos/render2.js <video> <wide|tall> <outDir>`. The voice is synthetic; say so in descriptions. Every terminal line is real output from a fresh thumbgate 1.102.0 install. Format rules: `YOUTUBE-FORMAT.md`.
