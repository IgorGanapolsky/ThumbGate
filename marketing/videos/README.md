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

## Slower cuts (24 Dec 2026)

Feedback from a non-technical viewer: too fast. `retime-slower.js` takes each scene's narration out of the published MP4, trims the silence and stretches it with ffmpeg rubberband (tempo 0.82, pitch kept), and fills the Edge TTS cache so `render3.js` can run without reaching the TTS service. `render3.js` is `render2.js` with: a caption held about 0.8 s per word (long enough to read aloud twice) and never shorter than the voice plus 1.4 s, scene minimums x1.25, and caption text about 40% larger. Hook scenes (the opening problem statements) now carry a short on-screen subtitle (`sub:` in `scenes2.js`), and their hold time and captions file use that text. The Grok confirmation scene starts a clean terminal so the check command and its output fit. `render3.js` stays a separate file so the published v2 files remain reproducible with `render2.js`; make scene or layout changes in both. Usage: save the old `-wide.mp4` and `-wide.en.vtt` as `<srcDir>/<name>-wide-orig.*` (default `/tmp/rt`), run `node retime-slower.js <name> [tempo] [srcDir]`, then `node render3.js <name> <wide|tall> <outDir>`. If the narration cache is empty and Edge TTS is reachable, `render3.js` generates it at `TG_TTS_RATE` (default `-18%`, about the same pace as the stretched audio).
