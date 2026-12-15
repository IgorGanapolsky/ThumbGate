# Security model

**Design.** The decision is made by code in the hook, not by the model. It runs locally and needs no cloud service. Rules are files you own. Gates that protect ThumbGate itself cannot be lifted from inside the agent's session: an agent running `thumbgate unblock` is denied.

**Tested, with the failures published.** On December 15 we red-teamed ourselves. 14 of 59 hook cases got through in the first run, and 23 of 74 broader cases behaved correctly. Each failure became a public issue. After [#6380](https://github.com/IgorGanapolsky/ThumbGate/pull/6380) every attack case in both sets is denied or asked on main, and the harmless controls still run. Case by case, with the 1.93.0 result next to it: [docs/SECURITY-AUDIT-2026-12-15.md](docs/SECURITY-AUDIT-2026-12-15.md). We wrote both the cases and the fixes, so this proves the known cases are covered, not that no other spelling exists.

**Fail mode.** If the gate runtime is missing, the default is to fail open and let the call run. Set `THUMBGATE_FAIL_MODE=closed` to refuse instead ([#6370](https://github.com/IgorGanapolsky/ThumbGate/pull/6370)). Closed by default is still open: [#6338](https://github.com/IgorGanapolsky/ThumbGate/issues/6338).

**What it is not.** Not a sandbox or an OS boundary. It sees the tool call the agent hands to the host, not what a program does after an approved call. `python3 cleanup.py` is allowed, because the rule cannot read what is inside the file. It does not stop prompt injection; it limits what an injected agent can do through the patterns it knows. Pair it with a container or VM for untrusted work.

**Gaps that remain.** Tracked in [#6359](https://github.com/IgorGanapolsky/ThumbGate/issues/6359).

| Gap on main today | Issue |
|---|---|
| Fails open by default when the runtime is missing | [#6338](https://github.com/IgorGanapolsky/ThumbGate/issues/6338) |
| Strict mode does not escalate every warning, and the Cursor adapter drops warnings to an allow | [#6343](https://github.com/IgorGanapolsky/ThumbGate/issues/6343) |
| Production deploys only warn, and there is no production-target detection | [#6352](https://github.com/IgorGanapolsky/ThumbGate/issues/6352) |
| No MCP server allowlist or tool-description pinning | [#6353](https://github.com/IgorGanapolsky/ThumbGate/issues/6353) |
| Supply-chain checks are a list of known-bad patterns, not a full install gate | [#6351](https://github.com/IgorGanapolsky/ThumbGate/issues/6351) |
| Code inside a script or program the agent runs is not read | by design |

Rules and the guidance they were built toward: [docs/SECURITY-BASELINE.md](docs/SECURITY-BASELINE.md). Threat model: [docs/THREAT_MODEL.md](docs/THREAT_MODEL.md). Report a bypass: [open an issue](https://github.com/IgorGanapolsky/ThumbGate/issues/new). This section is updated whenever a fix merges.
