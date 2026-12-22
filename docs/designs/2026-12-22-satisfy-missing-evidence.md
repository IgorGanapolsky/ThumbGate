# Refuse a satisfy whose evidence file is missing

Status: proposed, 2026-12-22. Issue AGENT-3804, PR #6807.

The code in PR #6807 was written before this document. The design-review check then asked for a design, so this describes that code plus one wording change that came out of writing it down.

## Terms

- **Gate**: a rule that a hook checks before an agent's tool call runs. It can block the call.
- **Condition**: a name in a gate's `unless` field. While the condition is satisfied, the gate lets the call through. A satisfy lasts 5 minutes.
- **Satisfy**: recording that a condition is met, with some evidence text. An agent does it with the MCP tool `satisfy_gate`; a person or script does it with `npx thumbgate satisfy --gate <condition> --evidence <text or path>`.
- **Evidence-file gate**: a gate with `unlessEvidenceFile: true`. Free text is not enough: the evidence must name a file. ThumbGate records the file's real path, size and sha256 (its **fingerprint**) at satisfy time, and the hook compares them again before the call.

One shipped gate is an evidence-file gate: `outbound-message-as-user`, which stops an agent posting a chat message as a person until `outbound_send_evidence` is satisfied with a proof file.

## Problem

An agent satisfies `outbound_send_evidence` with a path that does not exist, often a relative path from the wrong folder. Today:

1. `satisfy_gate` answers `satisfied: true`. No fingerprint is recorded, and nothing says so.
2. The agent sends its message. The hook finds no fingerprint and refuses the call as "not currently satisfied".

The gate is safe: the hook never lets the call through. The answer in step 1 is wrong, and the agent cannot tell what to fix. It tends to satisfy again the same way and loop.

## Goals and non-goals

Goals:

- When a condition needs an evidence file and none can be fingerprinted, both satisfy surfaces answer `satisfied: false`, say which folder was used, and suggest an absolute path.
- Such an attempt records nothing: no satisfaction state and no override entry in the audit trail.
- Conditions that need no file keep accepting free text.

Non-goals:

- No change to which gates block, who may approve, how long a satisfy lasts, or what the hook checks.
- No `--cwd` option for the CLI. Its launch folder is the caller's folder.
- The REST route `POST /v1/gates/satisfy` is not changed. See Accepted trade-offs.

## Proposed design

### The check

A new exported function in `scripts/gates-engine.js`:

`satisfactionEvidenceError(conditionId, evidence, options)` returns `null` when the satisfy may go ahead, or a reason string when it may not.

1. Return `null` for a condition id that is not a string, and for the break-glass condition. `satisfyCondition` already throws its own error for both, and those errors stay the ones callers see.
2. Load the gates that apply now, with the same loader the hook uses (`loadGatesConfig`), for the caller's project.
3. If no gate that applies to this project has `unless` equal to the condition and `unlessEvidenceFile: true`, return `null`.
4. Fingerprint the evidence with `evidenceFileFingerprint(evidence, options.cwd)`, the function `satisfyCondition` and the hook already use. If it succeeds, return `null`.
5. Otherwise return the reason.

The fingerprint fails for free text, a missing file, a folder, an empty file, and a file over 1 MB (`EVIDENCE_FILE_MAX_BYTES`, an existing limit). The reason covers all of these: "Evidence file not found or invalid in resolution directory `<dir>`; pass an absolute path to an existing, non-empty evidence file of 1 MB or less." The size limit is the wording change; the PR's first version left it out.

### The callers

| Caller | Folder used for a relative path | On a reason |
| --- | --- | --- |
| MCP `satisfy_gate` in `adapters/mcp/server-stdio.js` | `cwd` argument, else the session's folder | returns `{ satisfied: false, gate, reason }` as a normal tool result |
| `runCli` in `scripts/gate-satisfy.js` (`thumbgate satisfy`) | the folder the command ran in | prints `{ gate, satisfied: false, reason }` and exits 1 |
| `satisfyGate` in `scripts/gate-satisfy.js` (exported helper) | `options.cwd`, else the process folder | returns `{ gate, satisfied: false, reason }` |

Each caller builds one options object and passes it to both the check and `satisfyCondition`, so both use the same folder and project. On a reason, the caller returns before `satisfyCondition`, so nothing is written. In the MCP tool this also skips the later steps that mark lessons verified.

### Failure behavior

- **The gates config cannot be read.** `loadGatesConfig` throws, and so does the satisfy, for every condition except break-glass. Before this change a satisfy did not read the config. The hook cannot evaluate gates from that config either, so a visible error is better than a satisfy that means nothing. Nothing is recorded.
- **The file changes or disappears between the check and the record**, or after it. The hook fingerprints again before the call and refuses. The check is a better answer, not the enforcement.
- **An earlier valid satisfy exists.** A later refused attempt leaves it in place until it expires. It named a real file, and the hook still checks that file.

## Alternatives considered

- **Record it, and add a warning to the answer.** Smallest change, but `satisfied: true` with a warning is still a wrong answer, and agents read the flag.
- **Refuse inside `satisfyCondition`.** One place would cover every caller, REST and break-glass included. It would make a state-writing function load and depend on the gates config, and every caller would need to handle a new error or return shape. The strongest alternative; rejected to keep the change to the two surfaces in the report.
- **Hard-code `outbound_send_evidence`.** Simple, but an owner's own evidence-file gate in `extra-gates.json` would keep the bug.
- **Improve only the hook's refusal message.** That shipped on 2026-12-09 and says where the hook looked. The agent still hears "satisfied" first.

## Accepted trade-offs

- **The REST route still answers `satisfied: true` with no file.** It resolves paths on the API server, where a caller's file normally does not exist, so the right answer there is a separate API decision. It opens nothing: the hook still needs a fingerprint.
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
2. In `scripts/gate-satisfy.js`, build the options once in `runCli` and in `satisfyGate`, call the check, and return early on a reason.
3. Do the same in the `satisfy_gate` case of `adapters/mcp/server-stdio.js`.
4. Tests, with a temporary home, state folder and gates config holding one evidence-file gate:
   - a missing file through the CLI gives exit 1, `satisfied: false`, the folder and the absolute-path hint, and the condition stays unsatisfied; the same through MCP;
   - a relative path to a real file in the caller's folder is accepted by both and its fingerprint is returned;
   - free text for a condition without an evidence-file gate is still accepted by both;
   - an empty file and a file over 1 MB are refused, and the reason names the size limit.
5. Run `npm run test:gate-satisfy`, `node --test tests/mcp-tools-gates.test.js tests/satisfy-agent-path.test.js tests/test-suite-parity.test.js`, then the full suite in CI.

Rollback: revert the PR. No stored data changes shape.
