# ThumbGate in Linear ("Work on issue")

Linear can open an issue in a coding tool from the issue page (press W then O). ThumbGate plugs into that menu through Linear's **Custom script** option.

## Set up

```bash
npm i -g thumbgate
thumbgate linear install
```

Then in Linear: **Settings > Code & reviews > Configure coding tools**, turn on **Custom script**. Custom scripts run local commands, so use the Linear desktop app.

## What happens

1. Linear runs `thumbgate linear open` with the issue's prompt, identifier, branch and work directory (`LINEAR_*` variables).
2. ThumbGate searches your lessons (from past thumbs-downs) for ones that match the issue and puts up to five in front of Linear's prompt.
3. It starts your agent in the work directory: `claude` by default, or `--agent=codex` / `THUMBGATE_LINEAR_AGENT=codex`. If Linear started it without a terminal, it writes a `.command` file and opens it (macOS) or prints its path.

The lessons are context for the agent. Blocking still comes from the ThumbGate hooks installed in the agent: check them with `npx thumbgate doctor`.

`thumbgate linear install` will not replace another tool's custom script unless you pass `--force`. Try it without launching anything:

```bash
LINEAR_PROMPT="Fix the release push" thumbgate linear open --dry-run
```

Reference: https://linear.app/docs/open-issues-with-custom-scripts
