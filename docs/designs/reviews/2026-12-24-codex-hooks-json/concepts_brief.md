# Concepts brief: Codex hooks in hooks.json

Written by the author after the code on PR 6868 existed, as a check before merge. Nobody was asked questions; the answers below come from the repository, Codex's behavior as observed, and project instructions.

- **Goal:** ThumbGate checks a Codex agent's actions, so the "Beta" label on Codex can come off.
- **Why it did not:** `init --agent codex` wrote hooks into `config.json`, which Codex does not read for hooks.
- **Who is affected:** anyone who runs Codex, with `~/.codex` or a custom `CODEX_HOME`.
- **Must hold:** other tools' hooks are never removed; an agent cannot switch the check off by editing the hook files; a failed setup is reported as failed; nothing needs the npm registry.
- **Assumption:** the person trusts the hooks once in Codex with `/hooks`. ThumbGate cannot do that step.
