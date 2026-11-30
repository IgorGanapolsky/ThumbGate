---
"thumbgate": minor
---

Cut false blocks and warning noise from a real user session (graded 20/100):

- Read gate (token-shunt): `cat > f <<EOF`, `cat >> f` and `cat a > b` are writes, not reads; heredoc bodies are no longer parsed as commands; relative paths follow `cd` in the same command; bare `head`/`tail` (10 lines) never block; `head -N` above the slice only blocks when the file is measured above it.
- "No task scope": local `git add`/`git commit` warn once per session and repo, and not at all in a repo with no remote. The warning says how to set a scope (set_task_scope). Strict/live mode is unchanged.
- `.env` gates match `.env` file names only, never `os.environ` or `process.env`.
- `thumbgate init` adds `.thumbgate/` to `.gitignore` (creating it in a git repo that has none).
- Feedback captured over MCP lands in the repo the agent is working in: hooks keep the active project current, and capture uses it when fresh.
- New `thumbgate effect`: lessons retrieved (now including MCP retrieve_lessons) vs. repeat mistakes, and blocks later overridden, reported as likely false positives.
- Warnings are one short line (about 300 characters); reasoning stays in the log (`THUMBGATE_VERBOSE_WARNINGS=1` restores it inline).
