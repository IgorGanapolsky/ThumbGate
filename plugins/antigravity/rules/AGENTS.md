# ThumbGate Safety Guardrails

- Before executing destructive, production, credential, or irreversible commands, check them with ThumbGate `gate_check` and consult active `prevention_rules`.
- When the user reports an agent mistake (thumbs-down) or explicitly asks to remember a guardrail, record the sanitized lesson via ThumbGate `capture_feedback` (never storing secrets or credentials).
- Never claim a fix, deployment, or verification succeeded without direct observed command or API output.
