# Explainer videos

Free tools only: Pillow draws each frame, Piper reads the narration, ffmpeg encodes. No screen recorder, no paid editor, no account.

```bash
python3 marketing/videos/render_terminal.py <install-first-block|learns-across-sessions|grok-build-quickstart> <wide|tall> [outDir] \
  --voice en-us-libritts-high.onnx --speaker 0
# wide = 1920x1080 (site, YouTube, X, LinkedIn); tall = 1080x1920 (Shorts, Reels, TikTok)
# without --voice the video gets a silent track and captions only
```

Outputs: `<video>-<fmt>.mp4`, `.generated.vtt` captions and `-poster.jpg`, kept in `public/media/explainers/` (served at `/media/explainers/`, not in the npm package). Storyboards are in `storyboards.json`: `say` is both the burned-in caption and the narration.

## Where the terminal text comes from

Every terminal line is copied, trimmed but not reworded, from `recordings/2026-12-12/`, real runs of release 1.101.1 in a fresh home folder:

- `claude-plugin-install.txt`: `claude plugin install thumbgate --marketplace IgorGanapolsky/ThumbGate` and `claude plugin list` (Claude Code 2.1.346).
- `claude-code-force-push.txt`: Claude Code run headless (`claude -p`, stream-json with hook events) in an empty git folder; a scripted local model asked for `git push --force --dry-run` and `git status`. The hooks, Claude Code and git are real.
- `claude-code-learned-warning.txt`: same setup in a demo project whose `deploy:prod` only prints a line: deploy, a thumbs-down prompt, then a new session's warning.
- `grok-plugin-hook.txt`: the Grok plugin's `scripts/gate-check.sh` given the JSON grok sends. grok itself was not run, and the video says so.

Rules: show only commands that the install pages tell people to run; lessons you teach it warn, only catastrophic default gates block; at most one small line about paid plans and no price (quote only what /pricing says). Re-record when the output changes.

## Narration voice

Piper (MIT) with the `en-us-libritts-high` voice from Piper's GitHub release v0.0.2, trained on LibriTTS (CC BY 4.0, openslr.org/60), speaker 0. Do not swap in the `lessac` voice: its dataset licence is not for commercial use.
