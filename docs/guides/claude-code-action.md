# ThumbGate in Claude Code GitHub Actions

[`anthropics/claude-code-action`](https://github.com/anthropics/claude-code-action) runs Claude Code inside GitHub Actions: `@claude` mentions on issues and pull requests, PR reviews, and custom automation. Those runs are unattended, so nobody is watching when Claude reaches for `git push --force` or `rm -rf ~/`. ThumbGate adds deterministic PreToolUse checks to those runs. A matching command is denied before it executes, and the same command gets the same answer every time.

ThumbGate is free and MIT licensed. The enforcement path needs no account and no cloud.

## Option 1: load the ThumbGate plugin (recommended)

`claude-code-action` can install Claude Code plugins before Claude runs. Add the ThumbGate marketplace and plugin to the step you already have:

```yaml
      - name: Run Claude Code
        uses: anthropics/claude-code-action@v1
        with:
          anthropic_api_key: ${{ secrets.ANTHROPIC_API_KEY }}
          # Or, on a Claude Pro or Max plan:
          # claude_code_oauth_token: ${{ secrets.CLAUDE_CODE_OAUTH_TOKEN }}
          plugin_marketplaces: https://github.com/IgorGanapolsky/ThumbGate.git
          plugins: thumbgate@thumbgate-marketplace
```

The plugin registers ThumbGate's PreToolUse hook for every tool. Nothing is written to your repository.

## Option 2: install the CLI and wire user-level hooks

Use this when you pin installs with the ThumbGate installer instead of Claude Code plugins. Run it before the Claude step:

```yaml
      - name: Install ThumbGate checks
        run: |
          curl -fsSL -o "$RUNNER_TEMP/thumbgate-install.sh" https://thumbgate.ai/install.sh
          sh "$RUNNER_TEMP/thumbgate-install.sh"
          thumbgate cloud-setup
```

`thumbgate cloud-setup` writes the hooks to `~/.claude/settings.json` on the runner, keeps any hooks it did not write, and leaves the checkout unchanged, so Claude will not see or commit new files.

## Check that it works

Replay the hook decision locally. These commands print the same JSON Claude Code receives:

```bash
echo '{"tool_name":"Bash","tool_input":{"command":"git push --force origin main"}}' | thumbgate gate-check
echo '{"tool_name":"Bash","tool_input":{"command":"ls -la"}}' | thumbgate gate-check
```

The first prints `"permissionDecision":"deny"` with `[GATE:force-push] Force push blocked.` The second prints `{}`, so the command runs.

Measured on December 20, 2026 with ThumbGate 1.103.0, installed from the marketplace with Claude Code 2.1.353: the plugin's `gate-check` hook denied `git push --force origin main` (`force-push`) and `rm -rf ~/` (`rm-rf-home-or-root`), and allowed `ls -la`. `thumbgate cloud-setup` wrote the user-level hooks and left `git status` clean.

## Limits

- ThumbGate checks the tool calls it knows. It is not a sandbox, and prompt injection can still reach the agent. Keep the workflow permissions small. See the [security model](../SECURITY-MODEL.md).
- `claude-code-action` runs only for people with write access by default. Keep that default. See its [security notes](https://github.com/anthropics/claude-code-action/blob/main/docs/security.md).
- Each Claude run uses the Anthropic credential you configure. ThumbGate adds no model calls of its own on the enforcement path.

## Next

- [Cookbook & threat-intel guardrails eval recipe](claude-cookbook-guardrails-eval.md): pair `claude-code-action@v1` with held-out evals and deterministic checks for OpenClaw, SANDWORM_MODE, and harness-escape patterns.
