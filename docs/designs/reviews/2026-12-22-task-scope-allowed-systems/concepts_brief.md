# Concepts brief: limit which MCP systems a task scope can reach

Goal: a task scope can name the MCP servers an agent may call. Calls to other servers are denied while the scope is active.
Origin: Last Watchdog interview with HPE's David Hughes (23 Sep 2026): scope each agent to the few systems it needs, so a mistake inside the boundary cannot reach anything else.
Honesty note: the code (PR #6824) was written before this design; the design-review check then asked for it. The review judges that code's design.
Assumptions (autonomous run, answered from the repository): `set_task_scope` already limits file paths, protected paths, local-only mode and lease expiry (scripts/gates-engine.js `setTaskScope`, `evaluateLocalOnlyRemoteSideEffectGate`). Nothing limits MCP servers. Structural gates run before configurable gates in both `evaluateGatesAsyncInner` and `evaluateGatesInner`.
Decision: add optional `allowedSystems` to the scope, and one structural gate evaluated next to the local-only gate. ThumbGate's own server and built-in tools are never limited, so the scope can always be read and cleared.
Rejected: per-tool allowlists (too fine, too long to maintain); a config-file allowlist (not per task); hard-coding server names.
Out of scope: pace-based signals, cross-install baselines, limiting hosts or URLs inside Bash, limiting built-in tools.
