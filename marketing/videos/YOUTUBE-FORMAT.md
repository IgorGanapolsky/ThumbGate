# ThumbGate YouTube format rules v2 (Dec 16, 2026)

Supersedes the "Agent Mistake #N" series format in playbook.md. Reason: Igor's two channel reviews (34/100, then 37/100) said the Shorts read as clones of one premise, share one visual card, and blur two pitches. Read this before scheduling or cutting any Short.

## Rules
1. One pain point per video. Either "stop destructive commands before they run" or "why telling your agent never do X fails next session". Never both in one title or hook.
2. A distinct angle per Short. Allowed angles: real hook payload (stdin JSON in, permissionDecision out), before/after hook config diff, prompt-vs-hook comparison, decision-check scoreboard, honest limits, local gate vs enterprise endpoint layer. Not allowed: "Agent Mistake #N: AI tried X" repeats.
3. A visually distinct title card per Short: different accent color and background tint, a one-line kicker (HOOK PAYLOAD, BEFORE / AFTER, PROMPT vs HOOK, THE SCOREBOARD, TWO LAYERS). The renderer takes `theme: {accent, accent2, bg}` and `kicker` (marketing/videos/scenes3.js).
4. Every command on screen comes from real output on a fresh install (tarball, thumbgate 1.102.0 or newer). Say "ThumbGate denies this command", never "your agent tried X". Do not show warn-only commands (rm -rf ./src, curl | sh) as denied. Lessons you teach it WARN; only default gates BLOCK.
5. Honest limits belong in the video: not an OS sandbox, needs host hook support, pattern-based so some reworded deletes pass.
6. Competitor and enterprise comparisons describe the category (layer, scope, setup). Name a vendor only with what its own public page says, cite that page in the description, no disparagement.
7. No on-camera person or cloned voice of Igor. Faceless with burned-in captions, or a clearly synthetic narrator, and the description says "synthetic voice".
8. Install line everywhere: `curl -fsSL -o install.sh https://thumbgate.ai/install.sh && sh install.sh` then `thumbgate init --agent claude-code` (npm is frozen at 1.93.0). Never `npx thumbgate serve`.
9. 20 to 35 seconds, hook in 3 seconds, readable on mute. Description line 1 = what is shown; line 2 = thumbgate.ai link with UTM; pinned comment repeats the install line.

## Verdict on the queued Mistakes 4 to 7
Mistake #3 is already live; do not delete it (unlist only if Igor asks). For 4 to 7: re-cut, do not ship as is. Each is the same "AI tried X, blocked" premise with the same card. Turn each into one of the angles above (the five new Shorts built in this pass cover hook payload, config diff, prompt vs hook, scoreboard, local vs enterprise), and keep at most one "named scary command" Short per week, with a different card. Pause the schedule for 4 to 7 until re-cut.

## Where the new assets live
- Renderer and storyboards: marketing/videos/{render2.js,scenes3.js,tts_piper.py} in IgorGanapolsky/ThumbGate (free Piper voice en_US-ryan-high from huggingface.co/rhasspy/piper-voices, Playwright frames, ffmpeg).
- Rendered mp4s and descriptions: /mnt/project-files/youtube-redesign/v3/.

## Standing rules for every Short (Igor, 16 Dec 2026, after a 28/100 review)
1. Real terminal output on screen within 5 seconds. No slide-only Shorts. If the description says "real output from a fresh install", the video must show it.
2. The hook is a concrete tension (a command and its verdict), never a definition or a "what this is not" line.
3. Burned-in captions stay out of the bottom 20 percent and the right-hand button column (render2.js tall padding handles it).
4. Caveats ("not an OS sandbox", vendor references) go in the description. At most one short line on screen.
5. One CTA, shown once. The URL appears only on the button.
6. Voice: see VOICE.md (Kokoro am_michael at 0.88, about 145 words per minute).
