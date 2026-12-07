# Concepts brief: ThumbGate gate for Freehand's `pre_bash` hook

Freehand (github.com/microsoft/FreeHand, MIT, `freehand-ai`) gives its model one unsandboxed `bash` tool and no approval
prompt; its security page names a `pre_bash` hook as the place for a policy. ThumbGate already ships the same kind of
adapter for Pydantic AI Pax. Decisions: a thin adapter on the same gate engine (only a deny exits 2); fail closed; gate any
unknown event that carries a command; best-effort self-protect of `config.json`; `init --agent freehand` merges one entry
into the user config; small claims, no Microsoft affiliation. Contract verified from the `freehand-ai` 0.1.3 source (hooks.py).
Set aside: model-visible cost meter (not ours to own), snapshot-before-turn undo (new gate logic, overlaps the dejavu-gates
thread), untrusted-repo rule (Claude Code has folder trust), environment scrubbing (outside a hook adapter).
