# Concepts brief: outbound thumbs and the agent satisfy path

Source: Claude Enterprise field report relayed by Igor, 2026-12-09. No one was available to answer questions; assumptions below come from the repository.

- A thumbs-down about a post, message, comment or email must file under the most recent outbound action, never under a read command that happened to run last.
- If no outbound action is close by, the lesson is advice only and never counts toward the three-down block.
- A refusal for a gate that an agent can satisfy must lead with the agent steps (save proof, satisfy, resend) and must not tell the agent to ask the person.
- The MCP `satisfy_gate` tool and the PreToolUse hook must read and write the same state folder, and a refusal prints where it looked.
- Assumption: the hook's session folder (CLAUDE_PROJECT_DIR) is the right default, because the hook is what refuses the call.
- Out of scope here: the "done report" policy gate (separate design) and lesson ranking.
