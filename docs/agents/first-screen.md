# Homepage first screen: what it must always do (Igor, 2026-12-24)

The first screen of `public/index.html` (the hero, at 390px and at desktop width) must:

1. Sell ThumbGate for all coding agents in plain words, and show every supported agent as a chip (Claude Code, Grok Build, Kiro advisory, Codex Beta, Gemini CLI Beta). Labels match `config/product-facts.json` and the released build.
2. Never lead with one agent's command. The command appears only after a visitor picks an agent.
3. Keep Get Pro a clear, tappable button in every link state (not an underlined grey link).
4. Offer "Send this to my computer" on phones, and a path to `/for-business` for people who are not developers.

Guard: `tests/landing-first-screen.test.js` (includes a 390px browser check). A PR that changes the first screen needs before and after phone pictures in its body. One session owns the first screen; coordinate before editing it.
