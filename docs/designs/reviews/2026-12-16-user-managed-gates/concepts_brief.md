# Concepts brief: user-managed gates (Elephant, no code)

Igor, 2026-12-16: ThumbGate waits for thumbs. Let a person store rules ahead of time and change or delete them later, from `thumbgate dashboard --open` and the CLI. Changes must apply on the next agent command.

Assumptions (nobody to ask, answered from the repo and memory):
- Released behaviour at 1.101.3: `/override` is the person-only page (one-time token, typed APPROVE). It can disable a built-in rule (24h max), disable, enable or remove learned rules, allow a block once and release holds. Nothing can create a rule or edit one. The only hand route is `~/.config/thumbgate/extra-gates.json`, which is global, has no CLI and has no UI.
- Warn-versus-block model (Igor, 1 and 4 Dec): only catastrophic commands, secrets and the self-protect rules hard-block. Everything else warns. A person's own rule may block only if the person picks block.
- No pricing change: custom rules are not added to the free-tier cap.
- An agent must not be able to create, edit, delete or disable a rule. Mutations are person-only (the same session cookie and typed APPROVE as `/override`; in the CLI a real terminal, not an agent shell).
- Rules are per project (feedback dir), stored in `custom-gates.json`, a name `project-catalog.js` and `migrate-project-scope.js` already know.
- Pattern is a case-insensitive regex over the tool command, as in `rule-preview`; the person previews it against their own audit trail before saving.
