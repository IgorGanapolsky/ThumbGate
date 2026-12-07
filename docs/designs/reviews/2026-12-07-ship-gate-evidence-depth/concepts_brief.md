# Concepts brief: ship gate evidence depth

Source: The New Stack, "Anthropic packaged the software factory. Verification is the piece you need to build" (2026-12-05). Its claim: review is the cheapest signal, not proof the change works, and the scope of automatic approval should grow with the depth of verification behind it. A change that passed only review and unit tests should go to a human if it touches an API, a schema or a message format.

Concepts:
- **Evidence depth**: none, unit, integration. Derived from the names of the tests the ship gate selects for the diff, not counting the always-run baseline (`fastTests`).
- **Contract surface**: files other code, other versions or other people read (OpenAPI, specs, conformance, adapters, gate configs, receipt and ledger code, API server). A list in the policy file.
- **Observe, then enforce**: the article's rollout advice and our own law "observe before enforce". The gate ships in `observe` mode: it only prints the depth line. `enforce` mode downgrades an otherwise-routine PR to needs-igor when a contract surface has less than integration evidence.

Assumptions (nobody was available to ask): the gate stays deterministic and offline; depth is a name heuristic and says so; no merge rule changes until someone flips the mode in a reviewed policy change; the PR author cannot loosen it because the gate reads policy from main.

Non-goals: per-PR isolated environments, running anything, judging test quality.
