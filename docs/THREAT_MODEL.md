# ThumbGate Threat Model

ThumbGate is a **policy + learning layer** for AI coding agents, enforced through PreToolUse
hooks and MCP gates. This document states plainly **what that layer enforces** and — just as
importantly — **what it does not, and what you must pair it with**. A guardrail you can't reason
about is a guardrail you can't trust, so we publish the limits, not just the features.

## What ThumbGate is

A local-first interception layer between an AI coding agent (Claude Code, Cursor, Codex, Gemini
CLI, Amp, Cline) and its tool calls. On each call it can **allow / warn / block** based on policy
plus learned rules, and it captures corrections (👍/👎) and promotes them into prevention rules.

## Default posture and known gaps (main, December 15, 2026, after #6380)

Checked through the real PreToolUse hook (`thumbgate gate-check`) on a clean install of main, default mode, one session per case. Every case, with the first-run result next to it: [SECURITY-AUDIT-2026-12-15.md](SECURITY-AUDIT-2026-12-15.md). The rules: [SECURITY-BASELINE.md](SECURITY-BASELINE.md).

**Design.** The allow, warn, ask or deny decision is made by code that parses and matches the tool call. It does not ask a model and it does not change with the conversation. That is the property CrowdStrike's [OpenClaw research](https://www.crowdstrike.com/en-us/blog/crowdstrike-openclaw-research-exposes-llm-self-enforced-security-limitations/) recommends ("programmatic enforcement as a separate and dedicated guardrail system") and that NIST's [agent identity design tenets](https://www.nist.gov/blogs/cybersecurity-insights/design-tenets-agent-identity-management-systems) call separation of policy from reasoning and deterministic access decisions.

**Enforced by default.** Deny: destructive git, file, SQL and infrastructure commands in their reworded forms, secrets in commands, files and MCP arguments, credential-store reads, exfiltration, download-and-run, persistence, writes to agent and MCP client configs, privilege and defense-evasion changes, and an agent switching ThumbGate off or running `thumbgate unblock`. Ask: paths it cannot resolve, SQL files, URL and git installs, `npm publish`, `git commit --no-verify`, privileged containers. Warn: production deploys, network egress, learned 👎 rules. Strict mode (`THUMBGATE_STRICT_ENFORCEMENT=1`) turns high-risk warnings into asks and the listed asks (cluster changes, unlisted MCP tools, `gh auth token`, `systemctl enable`) into denies. `THUMBGATE_ENFORCEMENT=warn` downgrades the high and medium rules; the catastrophic tier never downgrades.

**Result of our own audit.** First run on thumbgate 1.93.0: 14 of 59 hook cases got through and 23 of 74 broader cases behaved correctly. After #6380 every attack case in both sets is denied or asked and the harmless controls still run. We wrote the cases and the fixes, so read this as "the known cases are covered".

**Gaps that remain.** Tracked in [#6359](https://github.com/IgorGanapolsky/ThumbGate/issues/6359).

**Closed the evening of December 15:** cluster changes ask or deny by policy with production-target detection ([#6394](https://github.com/IgorGanapolsky/ThumbGate/pull/6394)), an MCP server and tool allowlist ([#6395](https://github.com/IgorGanapolsky/ThumbGate/pull/6395)), strict-mode denies for `gh auth token` and `systemctl enable` ([#6396](https://github.com/IgorGanapolsky/ThumbGate/pull/6396)), the security baseline on Cursor with Cursor's ask prompt and strict-mode asks on high-risk warnings ([#6399](https://github.com/IgorGanapolsky/ThumbGate/pull/6399)), wider supply-chain checks ([#6400](https://github.com/IgorGanapolsky/ThumbGate/pull/6400)) learned 👎 rules refused in every spelling in strict mode ([#6404](https://github.com/IgorGanapolsky/ThumbGate/pull/6404)), the settings-only hook running the same catastrophic gates and baseline as `gate-check` ([#6409](https://github.com/IgorGanapolsky/ThumbGate/pull/6409)), MCP tool pinning against rug pulls and tool poisoning ([#6413](https://github.com/IgorGanapolsky/ThumbGate/pull/6413)) and the Cursor plugin passing an ask through instead of allowing it ([#6417](https://github.com/IgorGanapolsky/ThumbGate/pull/6417)). Details: [docs/SECURITY-BASELINE.md](SECURITY-BASELINE.md).

| Gap | Issue |
|---|---|
| MCP pinning (#6413) catches a changed or poisoned tool only as of the last `thumbgate mcp-pin --check` run; the hook cannot see tool descriptions itself | by design |
| Supply-chain checks are local rules (bundled popular-name and known-malware lists, flags, sources), not a reputation service: a new malicious package with an original name passes | by design |
| By default a learned 👎 rule warns, in every spelling; strict mode or `THUMBGATE_THUMBS_DOWN_BLOCKS=1` refuses it | by design |
| npm users get these fixes only after the next npm release | npm publishing is suspended |
| Code inside a script or program the agent runs is not read (`python3 cleanup.py` is allowed) | by design |

**Known false alarms.** Some routine commands still warn from the workflow checks, for example `rm -rf node_modules` and `git push origin feature/x`, and a plain `echo` that contains a force-push string warns. Strict mode denies several of these.

**What we do not claim.** ThumbGate holds no NIST certification or compliance attestation, and CrowdStrike has not endorsed it. NIST has not published an agentic control overlay yet, so nobody can honestly claim compliance with one. Prompt injection can still reach an agent that runs ThumbGate. ThumbGate limits what an injected agent can do at the tool-call boundary, for the patterns it knows. Treat it as one layer on top of a containment boundary, below.

Guidance we read while setting the default policy: NIST [design tenets for agent identity management](https://www.nist.gov/blogs/cybersecurity-insights/design-tenets-agent-identity-management-systems), [SP 800-53 Rev. 5](https://csrc.nist.gov/pubs/sp/800/53/r5/upd1/final), CrowdStrike [OpenClaw research](https://www.crowdstrike.com/en-us/blog/crowdstrike-openclaw-research-exposes-llm-self-enforced-security-limitations/), [SANDWORM_MODE](https://www.crowdstrike.com/en-us/blog/denying-the-worm-sandworm-mode-and-ai-toolchain-supply-chain-attacks/) and [agentic tool chain attacks](https://www.crowdstrike.com/en-us/blog/how-agentic-tool-chain-attacks-threaten-ai-agent-security/). "Aligned with" means we read them and built toward them. It does not mean certified.

## The enforcement boundary (the key distinction)

ThumbGate enforces at the **tool-call boundary** — the call the agent hands to the host. It is a
**policy and observability layer, not a containment boundary.** It decides on the *visible* call;
it does not own the OS, the filesystem, or the network.

### What the hook DOES enforce (policy layer)

- **Known-bad pattern gates** on the visible call — e.g. recursive `chmod`, destructive `rm`
  shapes, and dependency/typosquat installs (`slopsquat-guard`).
- **MCP-profile privilege-escalation detection** — flags a call that jumps outside the agent's
  declared tool allowlist (`agent-security-hardening`).
- **Task scope** — `allowedPaths` / `protectedPaths` for the current task. *Advisory at the hook
  layer:* it can deny a Write it sees; it cannot stop a process the OS still permits.
- **Claw-style gates** — dynamic-tool creation, screen/UI, identity, filesystem, and hybrid
  local/cloud escalation checks.
- **Claim / evidence gates** — block "done / deployed / merged" claims until paired evidence
  exists (the system governs its own agents, too).
- **Learning** — every caught mistake/correction is promoted to a rule, so a bypass caught once is
  denied next time instead of relearned.

### What the hook does NOT contain (honest limits)

A PreToolUse hook evaluates the call it is given. It therefore **cannot, by itself, stop execution
that happens one layer down** from the observed call:

- `curl … | bash` / `wget … | sh` — payload fetched and executed inside one approved call.
- **Write-then-run** — write an allowed helper script, then execute it.
- **Package-script wrappers** — `npm/pnpm/yarn run <script>` where the script does the real work.
- **Subprocess / process handoff** — work delegated to a process the hook never sees.
- **Network egress** the hook is not positioned to observe.

If your threat model includes a capable or adversarial agent, **a hook alone is insufficient.**
This is a property of the layer, not a defect to patch away — interception at the tool boundary is
the wrong place for containment.

## Recommended architecture: policy layer **on top of** a containment boundary

ThumbGate is strongest paired with an OS/sandbox boundary that owns what the hook cannot:

- an **allowlisted working directory** and a **minimal set of writable paths**;
- a **process boundary** (no unsupervised subprocess escape);
- a **network boundary** (egress allowlist) that treats package registries, proxies,
  and Hugging Face hosts as **hops, not trust boundaries** — GitLab's 2026-09 analysis
  showed an allowlisted package proxy became the sandbox escape path. Independent
  auth is still required; `STATIC_ALLOW` on `registry.npmjs.org` is not a credential
  destination. Writes consumed by hooks/CI/MCP are **trust handoffs**, not
  sandbox-contained execution (`allowlist-bridge-honesty`).

> **Containment (sandbox)** = what the agent physically *can* do.
> **ThumbGate (policy + learning)** = what the agent is *allowed* to do, and what it learns not to
> repeat.

You want both. ThumbGate does not replace seccomp/containers/VM isolation or Claude Code's own
sandbox — it makes the policy *on top of* those boundaries learnable and auditable. The
`stateful-helper-script-bypass` gate additionally **correlates helper-script and `package.json`
writes with later risky execution**, and blocks the common indirection chains it can see —
`curl … | bash`, `chmod +x` → execute, write-then-run, and package-script (`npm run …`) wrappers.
That is defense-in-depth that catches the obvious bypasses; it is **never** a substitute for the
containment boundary, because a determined agent can still reach execution paths the hook never
observes.

## Admin override (person-only)

When a gate blocks a call, the agent is told: "If the person wants to override, they can just say "admin override, go ahead" in chat (or run `thumbgate dashboard --open` and approve in the browser). An agent cannot approve it." The agent may open that page. It may not approve.

The person can also say it in plain words in chat: `admin override, go ahead`, `override <gate> for 2h: <reason>` or `unblock it`. Claude Code's UserPromptSubmit hook (the real JSON payload, never raw text or an agent's own output) then records an audited, time-boxed override (default 1 hour, 24 hours at most) for the gate that just blocked, or the named one. Catastrophic commands, secrets and ThumbGate's own protection stay hard blocks, and the grant stores are protected from agent writes.

`dashboard --open` creates a one-time token, keeps only its SHA-256 hash on disk, and passes the URL with the token directly to the browser launcher. The token is not printed to stdout or stderr. The browser trades it once, within 10 minutes, for an HttpOnly, SameSite=Strict cookie. Each action (allow that exact call once for 10 minutes, disable a rule for an hour, disable or remove a learned rule, release holds) also needs the word APPROVE typed in the page and a same-origin loopback request. The older dashboard Unblock panel's write routes need the same cookie. Catastrophic, secret and self-protect gates are never overridden from the page. Every action is audited.

**Limit.** This stops an agent that reads its command output or calls the local server directly. It is not a wall against an agent running as your own user that inspects process arguments, reads the browser's cookie store, or drives the browser. That is the same containment limit described above.

## Reporting a bypass

Found a way around a gate? That is exactly the contribution we want. Open a
[GitHub issue](https://github.com/IgorGanapolsky/ThumbGate/issues), or a private
[security advisory](https://github.com/IgorGanapolsky/ThumbGate/security/advisories/new) for
sensitive reports. Reported bypasses get promoted into prevention rules.
