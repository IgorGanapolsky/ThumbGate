# Concepts brief: additive checks pass self-protect; secret guard precision

Source: Claude field critique, 1 Dec 2026 (items 2 and 4), relayed by the project coordinator. No human was available for questions, so the Elephant answered from the repository and wrote the assumptions down.

- Problem 2: the `self-protect-config` floor denies every edit to `config/gates/**`, including one that only turns on a new check (a PR diagram check). Adding a check makes enforcement stricter, so it should not need the protected-change approval. Removing, changing or loosening a check still must.
- Problem 4: the secret guard denied reading `.env.example` (a committed template) and redacted plain prose in a user prompt.
- Assumption: "adding a check" means appending a whole new gate object; editing an existing gate is never treated as additive.
- Assumption: the first matching gate decides today, so an appended warning can hide a stronger gate that loads later (raised by Codex on PR #5514). Any design must close that.
- Assumption: a real GitHub fine-grained token always contains digits; template placeholders such as `github_pat_for_your_app` do not.
- Out of scope: the per-block outcome log (`thumbgate blocks`), moving workflow gates to an opt-in pack.
