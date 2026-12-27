# ThumbGate for Google Antigravity

Pre-action safety gates and thumbs-up/down learning memory for AI agents across **Antigravity App**, **Antigravity CLI**, **Antigravity IDE**, and **Remote Agents**.

## What This Plugin Provides

- **Hosted HTTPS MCP Server (`https://thumbgate.ai/mcp`)**: Connects over Streamable HTTP with OAuth 2.1 + PKCE (`S256`) and RFC 7591 Dynamic Client Registration — works on both local surfaces and headless Remote Agents.
- **Pre-Action Safety Checks (`gate_check`, `prevention_rules`)**: Inspect risky shell, git, deployment, or secret-handling actions before execution and surface matching prevention rules.
- **Feedback Memory (`capture_feedback`, `recall`, `retrieve_lessons`)**: Record thumbs-down mistakes and thumbs-up wins so lessons stay searchable and active across sessions.
- **Verification & Evidence (`verify_claim`, `proof_scorecard`)**: Verify completion claims against observed tool output before reporting done.

## Starter Workflows

1. **Pre-check a risky command**: *"Check whether my planned shell command triggers any ThumbGate safety gates"*
2. **Teach a permanent lesson**: *"Record a thumbs-down lesson so my AI agent avoids repeating this mistake"*
3. **Load project guardrails**: *"Recall prior ThumbGate lessons and prevention rules for this repository"*

## Authentication & Privacy

- Sign in with your ThumbGate account when prompted on first tool use (OAuth 2.1 with PKCE via `https://thumbgate.ai/oauth/authorize`).
- Never send raw secrets, API keys, or credentials in feedback payloads.
- Uninstall anytime from **Plugins > Installed** or via `agy plugin uninstall thumbgate`.

## Documentation & Support

- Product & docs: [https://thumbgate.ai](https://thumbgate.ai)
- Connectors & OAuth reference: [https://thumbgate.ai/docs/connectors](https://thumbgate.ai/docs/connectors)
- Source & issues: [https://github.com/IgorGanapolsky/ThumbGate](https://github.com/IgorGanapolsky/ThumbGate)
