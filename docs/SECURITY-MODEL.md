# Security model

**Design.** The decision is made by code in the hook, not by the model. It runs locally and needs no cloud service. Rules are files you own. Gates that protect ThumbGate itself cannot be lifted from inside the agent's session: an agent running `thumbgate unblock` is denied.

**Tested, with the failures published.** On December 15 we red-teamed ourselves. 14 of 59 hook cases got through in the first run, and 23 of 74 broader cases behaved correctly. Each failure became a public issue. After [#6380](https://github.com/IgorGanapolsky/ThumbGate/pull/6380) every attack case in both sets is denied or asked on main, and the harmless controls still run. Case by case, with the 1.93.0 result next to it: [docs/SECURITY-AUDIT-2026-12-15.md](SECURITY-AUDIT-2026-12-15.md). We wrote both the cases and the fixes, so this proves the known cases are covered, not that no other spelling exists.

**Fail mode.** If the gate runtime is missing, the hook fails closed: shell, write, edit, fetch and MCP calls are blocked until it is repaired, and read-only tools (Read, Grep, Glob, LS, WebSearch) still run so the agent can report the problem ([#6338](https://github.com/IgorGanapolsky/ThumbGate/issues/6338)). `THUMBGATE_FAIL_MODE=open` restores the old fail-open behaviour.

**What it is not.** Not a sandbox or an OS boundary. It sees the tool call the agent hands to the host, not what a program does after an approved call. `python3 cleanup.py` is allowed, because the rule cannot read what is inside the file. It does not stop prompt injection; it limits what an injected agent can do through the patterns it knows. Pair it with a container or VM for untrusted work.

**Gaps that remain.** Tracked in [#6359](https://github.com/IgorGanapolsky/ThumbGate/issues/6359).

**Closed the evening of December 15:** cluster changes ask or deny by policy with production-target detection ([#6394](https://github.com/IgorGanapolsky/ThumbGate/pull/6394)), an MCP server and tool allowlist ([#6395](https://github.com/IgorGanapolsky/ThumbGate/pull/6395)), strict-mode denies for `gh auth token` and `systemctl enable` ([#6396](https://github.com/IgorGanapolsky/ThumbGate/pull/6396)), the security baseline on Cursor with Cursor's ask prompt and strict-mode asks on high-risk warnings ([#6399](https://github.com/IgorGanapolsky/ThumbGate/pull/6399)), wider supply-chain checks ([#6400](https://github.com/IgorGanapolsky/ThumbGate/pull/6400)) learned 👎 rules refused in every spelling in strict mode ([#6404](https://github.com/IgorGanapolsky/ThumbGate/pull/6404)), the settings-only hook running the same catastrophic gates and baseline as `gate-check` ([#6409](https://github.com/IgorGanapolsky/ThumbGate/pull/6409)), MCP tool pinning against rug pulls and tool poisoning ([#6413](https://github.com/IgorGanapolsky/ThumbGate/pull/6413)) and the Cursor plugin passing an ask through instead of allowing it ([#6417](https://github.com/IgorGanapolsky/ThumbGate/pull/6417)). Details: [docs/SECURITY-BASELINE.md](SECURITY-BASELINE.md).

| Gap on main today | Issue |
|---|---|
| MCP pinning (#6413) catches a changed or poisoned tool only as of the last `thumbgate mcp-pin --check` run; the hook cannot see tool descriptions itself | by design |
| Supply-chain checks are local rules (bundled popular-name and known-malware lists, flags, sources), not a reputation service: a new malicious package with an original name passes | by design |
| By default a learned 👎 rule warns, in every spelling; strict mode or `THUMBGATE_THUMBS_DOWN_BLOCKS=1` refuses it | by design |
| npm users get these fixes only after the next npm release | npm publishing is suspended |
| Code inside a script or program the agent runs is not read | by design |

Rules and the guidance they were built toward: [docs/SECURITY-BASELINE.md](SECURITY-BASELINE.md). Threat model: [docs/THREAT_MODEL.md](THREAT_MODEL.md). Report a bypass: [open an issue](https://github.com/IgorGanapolsky/ThumbGate/issues/new). This section is updated whenever a fix merges.
