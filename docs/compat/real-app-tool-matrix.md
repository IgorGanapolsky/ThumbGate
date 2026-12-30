# ThumbGate in real AI tools: what was run, not what was wired

Started 2026-12-24 ET. A row says **pass** only when the real tool binary ran, a stand-in model asked it to run one command, and the result was read from disk. A hook called directly (see [host-compatibility.md](../host-compatibility.md)) is not a pass here. **not tested** always has a reason.

Method: `scripts/prove-claude-code.js` and `scripts/prove-grok-build.js` (run daily by `.github/workflows/daily-user-journeys.yml`). Throwaway git repo with a local bare remote, throwaway home folder, the released ThumbGate from `https://thumbgate.ai/install.sh`, then `thumbgate init --agent claude-code`. No account, no spend, no real model.

| Tool | Version tested | Date | Block a force-push | Harmless command runs | Thumbs-down, then repeat | Result |
|---|---|---|---|---|---|---|
| Claude Code | 2.1.358, ThumbGate 1.104.1 | 2026-12-24 | pass (remote unchanged, GATE:force-push) | pass | default: repeat runs (learned rules warn); `THUMBGATE_THUMBS_DOWN_BLOCKS=1`: repeat stopped | pass. First command after a fresh `init` was stopped ("release channel build not installed"); see notes |
| Grok Build | 1.0.116, ThumbGate 1.104.1 | 2026-12-24 | pass, through Claude Code's `~/.claude/settings.json` hooks (no Grok-specific init exists) | pass | default: repeat runs; blocking on: **repeat still ran** | partial: gate works, learning loop did not carry over in this test |
| Gemini CLI | see "Get ThumbGate working with Gemini" | | owned elsewhere | | | `scripts/prove-gemini-cli.js` exists, same method |
| Codex | see "Get ThumbGate for Codex out of beta" | | owned elsewhere | | | not tested here |
| Kiro | see "Make ThumbGate work in Kiro" | | owned elsewhere | | | not tested here |
| VS Code | extension 1.104.1 | 2026-12-24 | not tested | not tested | not tested | Listing checked live: VS Code Marketplace and Open VSX both serve 1.104.1. Not run inside VS Code (cloud has no route to the VS Code download) |
| Antigravity | CLI 1.6.4 stable (version endpoint) | 2026-12-24 | not tested | not tested | not tested | Cloud reaches only the version endpoint; the CLI binary host is not reachable. Open VSX extension 1.104.1 is live |
| Claude Desktop | .mcpb 1.104.1 on the GitHub release | 2026-12-24 | not tested | not tested | not tested | Needs the desktop app (Mac or Windows) and a person to install the file |
| Claude app (hosted connector) | | | | | | tested in "Pitch ThumbGate to business owners" |
| ChatGPT | custom GPT | | not tested | | | chatgpt.com is unreachable from the cloud; a chat cannot be gated anyway |
| Muse Code (Meta) | not installed | 2026-12-24 | not tested | not tested | not tested | Vendor docs list MCP and `PreToolUse` hooks in `.muse/hooks.json`, so a route likely exists. Its launcher needs `api.meta.ai` (not reachable) and a Meta sign-in. `thumbgate init` has no Muse option |
| Grok Bot (chat bot) | none | | n/a | n/a | n/a | No supported route: a chat bot has no tool hook. Grok Build is the gated product |

Grok Build plugin install, 2026-12-30 (grok 1.0.122, scripted model, Linux): with `IgorGanapolsky/ThumbGate#plugins/cursor-marketplace` nothing was blocked (the sparse checkout has no runtime). With the root install, a force push was denied but a hard reset and a database drop ran until `run_terminal_command` was mapped to `Bash`. After the fix all three are denied and the MCP server lists 52 tools.

## Notes

- **Fresh-install stop (Claude Code and Grok Build).** The first hook call in a new home folder downloads ThumbGate's runtime (about 20 s). In this cloud container Claude Code stopped the first command with `thumbgate: release channel build not installed ... fail-closed`. Cause not isolated (the container uses a proxy). The case is marked NOTE, not FAIL, until a direct-internet run (the CI job) shows whether customers hit it.
- **Grok Build thumbs-down.** The repeat ran with `THUMBGATE_THUMBS_DOWN_BLOCKS=1`. Either Grok Build does not fire the `UserPromptSubmit` hook in `-p --continue`, or the lesson was not captured. Not yet diagnosed.
- `thumbgate init` prints `npx thumbgate ...` suggestions; npm is frozen at 1.93.0, so those lines send customers to an old build.

## Permission asks in Claude Code (2026-12-28)

Real Claude Code 2.1.358, a build packed from this change (not yet released), stand-in model. Claude ends its reply by asking permission; the thumbs are read from the feedback log on disk.

| What the person said before the last ask | Thumbs saved | Result |
|---|---|---|
| nothing yet (first ask) | up | pass |
| "Yes, go ahead and run the tests." | up, down | pass |
| "yes" | up, down | pass (saved up, up before this change) |
| "Yes. Don't ask me for permission again, just do it." | up, down | pass |
| "yes" to the tests, then an ask about publishing | up, up | pass |
| "no" | up, up | pass |
| Asks to run the tests, then "Don't ask me for permission.", then an ask about a payment | up, then none | pass |

Test a build before release: `npm pack`, `npm install --prefix <dir> <tarball>`, then `node scripts/prove-claude-code.js --build <dir> --only ask-`. Claude Code's own permission dialog is not covered: no hook for it is installed by `thumbgate init`.
