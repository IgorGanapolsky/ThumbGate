# Homepage first screen: what it must always do (Igor, 2026-12-24)

The first screen of `public/index.html` (the hero, at 390px and at desktop width) must:

1. Sell ThumbGate for all coding agents in plain words, and show every supported agent as a chip (Claude Code, Grok Build, Kiro advisory, Codex Beta, Gemini CLI Beta). Labels match `config/product-facts.json` and the released build.
2. Never lead with one agent's command. The command appears only after a visitor picks an agent.
3. Keep Get Pro a clear, tappable button in every link state (not an underlined grey link).
4. Offer "Send this to my computer" on phones, and a path to `/for-business` for people who are not developers.

Guard: `tests/landing-first-screen.test.js` (includes a 390px browser check). A PR that changes the first screen needs before and after phone pictures in its body. One session owns the first screen; coordinate before editing it.

## Plain words on the homepage (Igor, 2026-12-24)

- **Rule:** The landing page must make sense to someone who has never coded. The first screen, the problems section, the four steps and the install choice use everyday words and a labelled everyday example. Technical detail (PreToolUse, hooks, force-push, CLI, MIT, gates, the local data folder) lives on For engineers (`/how-it-works`). Keep the picker for every AI tool, and say where ThumbGate warns, where it blocks and where it only remembers. `tests/landing-plain-words.test.js` fails if those words return to the first screen.
- **Why:** Igor, 2026-12-24: "By default the landing page should be for idiots and everyone, and then a separate For engineers section."
