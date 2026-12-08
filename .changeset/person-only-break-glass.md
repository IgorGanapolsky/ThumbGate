---
'thumbgate': patch
---

Break glass is now the person's to open. Type `break glass: <reason>` in Claude Code chat (read from the prompt hook's JSON payload, never from raw text or environment variables) or run `npx thumbgate break-glass` in your own terminal; the command now refuses a caller that has no terminal or runs inside an agent runtime. The self-protect floor also refuses an agent's Bash call that runs `thumbgate break-glass`, `breakglass`, `hook-auto-capture` or `cursor-prompt` in the common shell forms (wrappers, package runners, `bash -c`, path-prefixed binaries), a child `claude -p "break glass: ..."` call, or an interpreter one-liner that calls `breakGlassEmergency(`. This closes the shell-run break-glass route that the previous release left open. It does not stop an agent that writes and runs its own script as your OS user; that needs a grant store the agent cannot write.
