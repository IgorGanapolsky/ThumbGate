# Refuse a satisfy whose evidence file is missing

Status: proposed, 2026-12-22. Issue AGENT-3804, PR #6807.

The code in PR #6807 was written before this document. The design-review check then asked for a design, so this describes that code plus two changes that came out of the review: the size limit in the message, and what happens when the gates cannot be loaded.

## Terms

- **Gate**: a rule that a hook checks before an agent's tool call runs. It can block the call.
- **Condition**: a name in a gate's `unless` field. While the condition is satisfied, the gate lets the call through. A satisfy lasts 5 minutes.
- **Satisfy**: recording that a condition is met, with some evidence text. An agent does it with the MCP tool `satisfy_gate`; a person or script does it with `npx thumbgate satisfy --gate <condition> --evidence <text or path>`.
- **Evidence-file gate**: a gate with `unlessEvidenceFile: true`. Free text is not enough: the whole evidence text must be the path of a file. ThumbGate records the file's real path, size and sha256 (its **fingerprint**) at satisfy time, and the hook compares them again before the call.

- **Project**: the repository or folder a satisfy belongs to. ThumbGate works it out from the caller's folder (`cwd`), so a different folder can mean a different project and different project-specific gates.
- **Session's folder**: the folder the agent's session is working in, which is where the hook runs. The MCP server can have another folder of its own.
- **Break-glass condition**: `thumbgate_break_glass`, an emergency override. Only a person sets it, with `npx thumbgate break-glass` in their own terminal. A satisfy of it through `satisfy_gate` or `thumbgate satisfy` always throws an error.

One shipped gate is an evidence-file gate: `outbound-message-as-user`, which stops an agent posting a chat message as a person until `outbound_send_evidence` is satisfied with a proof file.

## Problem

An agent satisfies `outbound_send_evidence` with a path that does not exist, often a relative path from the wrong folder. Today:

1. `satisfy_gate` answers `satisfied: true`. No fingerprint is recorded, and nothing says so.
2. The agent sends its message. The hook finds no fingerprint and refuses the call as "not currently satisfied". Since 2026-12-09 it also says which state file, project and folder it looked in, but not that the evidence file was missing.

The gate holds: the hook does not accept a satisfy without a fingerprint. The answer in step 1 is wrong, and the agent cannot tell what to fix. It tends to satisfy again the same way and loop.

## Goals and non-goals

Goals:

- When a condition needs an evidence file and none can be fingerprinted, both satisfy surfaces (the MCP tool and the CLI) answer `satisfied: false`, say which folder was used, and suggest an absolute path.
- Such an attempt records nothing: no satisfaction state and no override entry in the audit trail. (ThumbGate logs every satisfy as an override, because it unlocks a blocked call.)
- Conditions that need no file keep accepting free text.

Non-goals:

- No change to which gates block, who may approve, how long a satisfy lasts, or what the hook checks.
- No `--cwd` option for the CLI. Its launch folder is the caller's folder.
- No check that the condition name exists. A typo, or a gate's id given instead of its condition, is still recorded as satisfied, as today.
- The REST route `POST /v1/gates/satisfy` is not changed. See Accepted trade-offs.

## Proposed design

### The check

A new exported function in `scripts/gates-engine.js`:

`satisfactionEvidenceError(conditionId, evidence, options)` returns `null` when the satisfy may go ahead, or a reason string when it may not.

1. Return `null` for a condition id that is not a string, and for the break-glass condition. `satisfyCondition` already throws its own error for both, and those errors stay the ones callers see.
2. Load the gates that apply now, with `loadGatesConfig`, for the caller's project. That covers the shipped gates, learned gates and the owner's own gates file (`~/.config/thumbgate/extra-gates.json`). If loading throws, return `null`.
3. If no gate that applies to this project has `unless` equal to the condition and `unlessEvidenceFile: true`, return `null`.
4. Fingerprint the evidence with `evidenceFileFingerprint(evidence, options.cwd)`, the function `satisfyCondition` and the hook already use. If it succeeds, return `null`.
5. Otherwise return the reason.

The fingerprint fails for free text, a missing file, a folder, an unreadable or empty file, a file over 1 MB (`EVIDENCE_FILE_MAX_BYTES`, an existing limit), and text over 4096 characters or with a line break. The reason covers all of these: "Evidence file not found or invalid in resolution directory `<dir>`; pass an absolute path to an existing, non-empty evidence file of 1 MB or less." The number comes from the constant.

### The callers

| Caller | Folder used for a relative path | On a reason |
| --- | --- | --- |
| MCP `satisfy_gate` in `adapters/mcp/server-stdio.js` | `cwd` argument, else the session's folder, else the server's own folder | returns `{ satisfied: false, gate, reason }` as a normal tool result |
| `runCli` in `scripts/gate-satisfy.js` (`thumbgate satisfy`) | the folder the command ran in | prints `{ gate, satisfied: false, reason }` and exits 1 |
| `satisfyGate` in `scripts/gate-satisfy.js` (exported helper) | `options.cwd`, else the process folder | returns `{ gate, satisfied: false, reason }` |

Each caller builds one options object and passes it to both the check and `satisfyCondition`, so both use the same folder and project. On a reason, the caller returns before `satisfyCondition`, so nothing is written. In the MCP tool this also skips the later steps, which mark any lessons (saved past corrections) named in the call as verified.

### Failure behavior

- **The gates cannot be loaded**, for example because a gates file is malformed. The check returns `null` and the satisfy is recorded as it was before this change. The PR's first version let the error through, which would have broken ordinary free-text satisfies whenever a learned-gates file was malformed. The check only improves an answer, so it must not add a new way to fail. In this state the hook's gate evaluator already lets calls pass (`evaluateGatesInner` returns null on a load error). That is existing behavior and this change does not touch it.
- **The owner's gates file cannot be parsed.** The loader logs a warning and drops those gates, so an evidence-file gate defined there is not seen by the check, or by the hook.
- **The file changes or disappears between the check and the record**, or after it. The hook fingerprints again before the call and refuses. The check is a better answer, not the enforcement.
- **An earlier valid satisfy exists.** A later refused attempt leaves it in place until it expires. It named a real file, and the hook still checks that file.

## Alternatives considered

- **Record it, and add a warning to the answer.** Smallest change, but `satisfied: true` with a warning is still a wrong answer, and agents read the flag.
- **Refuse inside `satisfyCondition`.** One place would cover every caller, REST and break-glass included. It would make a state-writing function load and depend on the gates config, and every caller would need to handle a new error or return shape. The strongest alternative; rejected to keep the change to the two surfaces named in AGENT-3804.
- **Hard-code `outbound_send_evidence`.** Simple, but an owner's own evidence-file gate in `extra-gates.json` would keep the bug.
- **Describe the file requirement in the `satisfy_gate` tool schema.** The schema calls `evidence` only "Evidence text". Better wording would prevent some mistakes, but it cannot correct a wrong answer. Worth doing as a follow-up.
- **Improve only the hook's refusal message.** The 2026-12-09 change did part of this by saying where the hook looked. The agent still hears "satisfied" first.

## Accepted trade-offs

- **The REST route still answers `satisfied: true` with no file.** On a hosted server a path refers to the server's disk, not the caller's; on a local server it is the same disk. The right answer there is a separate API decision, left as a follow-up. It opens nothing: the hook still needs a fingerprint.
- **Gates that come only from a harness file are not checked.** The hook picks an extra gates file (a harness) per tool call; a satisfy has no tool call to pick one from, so the check sees only a harness set in `THUMBGATE_HARNESS_CONFIG`. An evidence-file gate in another harness would keep today's wrong answer. No shipped harness has one.
- **The MCP `cwd` argument is not in the tool's schema**, and a folder outside the server's workspace throws an error. Both are existing behavior. The default, the session's folder, is the normal case.
- **A condition shared by an evidence-file gate and an ordinary gate now needs a file for both.** No shipped condition is shared this way.
- **The evidence is hashed twice on success**, once in the check and once when recording. Files are 1 MB or less, and a satisfy is not on the hook's path.

## Files

- `scripts/gates-engine.js`: `satisfactionEvidenceError` and its export.
- `scripts/gate-satisfy.js`: `runCli` and `satisfyGate` call it first.
- `adapters/mcp/server-stdio.js`: `satisfy_gate` calls it first.
- `tests/satisfy-evidence-validation.test.js`: new tests.
- `package.json`: adds that test file to `test:gate-satisfy`.
- `docs/VERIFICATION_EVIDENCE.md` and `.changeset/satisfy-missing-evidence.md`: record and patch release note.

## Detailed Implementation Plan

1. Add `satisfactionEvidenceError` below `evidenceFileFingerprint` in `scripts/gates-engine.js` and export it.
2. In `scripts/gate-satisfy.js`, build the options once in `runCli` and in `satisfyGate`, call the check, and return early on a reason. `satisfyGate` has no caller outside the tests today; it is exported for tools, so it follows the same rule.
3. Do the same in the `satisfy_gate` case of `adapters/mcp/server-stdio.js`.
4. Tests, with a temporary home, state folder and gates config holding one evidence-file gate:
   - a missing file through the CLI gives exit 1, `satisfied: false`, the folder and the absolute-path hint, and the condition stays unsatisfied; the same through MCP;
   - a relative path to a real file in the caller's folder is accepted by both and its fingerprint is returned;
   - free text for a condition without an evidence-file gate is still accepted by both;
   - a folder, an empty file, a file over 1 MB and free text are refused through `satisfyGate`, and the reason names the size limit;
   - a refused attempt keeps an earlier valid satisfy and writes no override record;
   - with a malformed gates config, a free-text satisfy still works.
5. Run `npm run test:gate-satisfy`, `node --test tests/mcp-tools-gates.test.js tests/satisfy-agent-path.test.js tests/test-suite-parity.test.js`, then the full suite in CI.

Rollback: revert the PR. No stored data changes shape.

<!-- design-review
verdict: GO
doc_sha256: a103413a404f4b442781f1e6fbe42fb511d099810af1b81e1a28ff02f1fdb35f
author_run: session_01XTbxEZmP8Ah26diuKaUeqd
stamped_at: 2026-12-22T13:32:33Z
egm_commit: d306fb1fe813115d2ee5da11abb3fc949f4962ee
review comprehension: docs/designs/reviews/2026-12-22-satisfy-missing-evidence/comprehension.md
report_sha256 comprehension: 82119390b2d03b228ecea0ff4eed61a1b894f5639c7759b4dbbce6e05c325117
review adversarial: docs/designs/reviews/2026-12-22-satisfy-missing-evidence/adversarial.md
report_sha256 adversarial: 5a6a563e9d771f9372fb2f57fab685d72363d7d388c34532bf3ed1662b262538
review readiness: docs/designs/reviews/2026-12-22-satisfy-missing-evidence/readiness.md
report_sha256 readiness: 439c6f9be819d8cf6c9ea7bded1231ffdf9507bae348f9ed1bfc0b32530f7455
-->
