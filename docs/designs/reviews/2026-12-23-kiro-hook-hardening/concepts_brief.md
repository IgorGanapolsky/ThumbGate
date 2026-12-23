# Concepts brief: Kiro hooks, round two

Source: the first live Kiro test (23 Dec 2026, from the project chat) and Igor's decision that `--global` keeps Kiro's thumbs under `~/.thumbgate` with no `.thumbgate/` per repo.

*   Who: a person who runs ThumbGate hooks in Kiro CLI V3 across many repos.
*   Pain 1: global hooks create `.thumbgate/` in every opened repo.
*   Pain 2: self-protect refuses plain reads of `.kiro/hooks` (it matched `find`, `install` and other words anywhere).
*   Pain 3: a stored "thumbs up" has no subject; Kiro's prompt hook gives only the typed text.
*   Decisions made without asking (the person asked agents to decide): shared store path `~/.thumbgate/kiro`; own-store folders keep their store; self-protect keys on the command word, not on words in arguments; the reply is kept through the Agent Stop hook, as the only documented point where the agent's last message exists.
*   Assumption written down: the main-agent Stop payload may carry `assistant_response`; unverified live. If it does not, nothing is stored and thumbs stay as today.
*   Out of scope: force-push gate matching, Kiro chat storage, new gates.
