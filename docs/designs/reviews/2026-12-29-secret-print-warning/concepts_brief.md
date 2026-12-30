# Concepts brief: warn when a command prints a secret

Autonomous run: nobody was asked; answers come from the repository and a 50-case allow/block round using fake values.

- Goal: an agent that is about to print a secret into its transcript sees a warning with a safer command.
- Also: copying an SSH public key is not treated as a credential leak.
- Non-goals: blocking, shell parsing, detecting secrets inside commit messages or URLs.
- Constraint: since 2026-12-01 only catastrophic commands hard-block, so this is `warn`.
