---
'thumbgate': patch
---

Close the one-call self-unlock of ThumbGate's own protection files. Approvals now record who made them: only the person's chat `approve <file>` (read from the hook's stdin payload, no longer from prompt environment variables) and break glass can lift the self-protect floor. The `approve_protected_action` MCP tool and `POST /v1/gates/protected-approval` still record approvals for ordinary protected files, but those approvals do not unlock gate config, learned-rule stores, hook scripts or agent settings. `satisfy_gate` can no longer set the break-glass condition, `governance-state*.json` joins the protected files, a person approval no longer covers a shell command that writes a floor file, and the export tools refuse output paths that are gate config or learned-rule files. An agent that runs arbitrary code in your user account, and `thumbgate break-glass` run from a shell, are not covered by this change.
