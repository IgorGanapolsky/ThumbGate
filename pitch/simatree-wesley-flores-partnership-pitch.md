# Simatree Partnership Note

**To:** Wesley Flores, Simatree  
**From:** Igor Ganapolsky, ThumbGate  
**Subject:** Exploring pre-action policy checks for data-agent workflows

---

Hi Wesley,

I’m reaching out to explore whether ThumbGate could fit into data-agent work at Simatree. When an agent proposes a SQL or other tool call, teams may need to review its business purpose and the proposed change before the call runs.

I built ThumbGate as an open-source, local-first policy and observability layer. It evaluates proposed tool calls in an agent pre-action hook and can allow, warn, or deny under configured policies. What it evaluates depends on which calls are routed through the hook and how the policies are configured.

I reviewed `scripts/simatree-data-governance.js` in my repository. It checks SQL for destructive patterns and, for destructive operations, checks business intent against its rules, a non-empty `targetEntities` list, a HIGH or CRITICAL risk tier, and a `rollbackPlan.snapshotId`. Its `--sql` CLI path currently sets `targetEntities` to `["unspecified"]`, leaves the risk tier at its default MEDIUM, and does not provide rollback metadata. I have not run it here, so I am not including a claimed sample output; the CLI path would need to accept the additional policy inputs before it could demonstrate an allowed destructive operation.

If useful, I’d like to review one representative workflow with you, map which proposed calls the hook can inspect, and decide whether a small integration or co-written technical example makes sense. We can be explicit about cases the hook does not evaluate.

Would you be open to a short working session?

Best,

Igor Ganapolsky  
Founder, ThumbGate  
https://thumbgate.ai
