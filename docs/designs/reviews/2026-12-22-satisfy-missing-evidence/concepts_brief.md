# Concepts brief: refuse a satisfy whose evidence file is missing

Goal: `satisfy_gate` and `thumbgate satisfy` stop answering `satisfied: true` when the gate that uses the condition needs an evidence file and none could be read.
Honesty note: a Linear coding run wrote the code first (PR #6807, AGENT-3804). This brief and the design were written afterwards, when the design-review check asked for them. The review judges that code's design.
Assumptions (autonomous run, answered from the repository): the hook already refuses such a satisfy, because `gateUnlessSatisfied` needs a recorded fingerprint, so this is a wrong answer and not a hole in the gate. One shipped gate sets `unlessEvidenceFile` (`outbound-message-as-user`, condition `outbound_send_evidence`). The resolution folder and the "looked in" note shipped earlier in 2026-12-09-outbound-thumb-and-agent-satisfy.
Decision: check before recording, in one shared helper that reuses the hook's own fingerprint function. Return `satisfied: false` with the reason and record nothing.
Rejected: warn but still record; reject inside `satisfyCondition` for every caller; hard-code the one condition name.
Out of scope: which gates block, who may approve, expiry, the REST route `POST /v1/gates/satisfy`, a `--cwd` option.
