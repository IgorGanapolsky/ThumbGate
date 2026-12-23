---
"thumbgate": patch
---
Gemini CLI: ThumbGate now stops commands there. Earlier releases wrote hook names Gemini CLI skips (PreToolUse, UserPromptSubmit), answered in a shape it ignores, and learned nothing from a thumbs-down typed there. `thumbgate init --agent gemini` now writes BeforeTool and BeforeAgent, removes the old entries, and leaves a settings file it cannot parse alone; `thumbgate uninstall` removes them. Update, then run it again. New `thumbgate init --agent antigravity` writes Google Antigravity's hooks.json; that one is checked against its documented payload, not yet inside Antigravity. `node scripts/prove-gemini-cli.js` runs the checks inside a real Gemini CLI with a stand-in model.
