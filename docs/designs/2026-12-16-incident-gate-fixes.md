# Consistent decisions for shell operations

## Problem

A developer restoring one file should be able to continue. Restoring an entire working tree can erase edits and deserves one confirmation, even when several options indicate the same risk. The same distinction between intent and spelling matters for Windows paths, cloud operations and nested agent launches. This change uses the existing pre-tool evaluator. It introduces no new permission, network request or persisted user data.

## Proposed design

Use the argument boundaries that the existing parser supplies. Keep option values separate from operands. Retain quoted path boundaries and a single command argument for the existing bounded nested evaluation. Apply the existing decision precedence across independent findings. A denial still wins over a request for approval.

| Operation | Expected decision | Ordinary control |
| --- | --- | --- |
| Git checkout with force, or a whole-tree checkout or restore | Ask once per operation under `git-discard-worktree`. Count a restore that updates both index and worktree. | A named file or index-only restore remains allowed. |
| Indirect Git path list | Ask when the worktree can change. Never read the path list or standard input. | An index-only restore stays allowed. |
| Recursive Windows deletion with an apparent split path | Deny the ambiguous operation. Keep option arguments and independently quoted targets distinct. | A quoted build path with a filter stays allowed. |
| AWS command with global options | Find the service and action after parsing supported options. Keep the existing destructive compute and storage denials. Ask for IAM deletions under `tg-sec-iam-change`. | A read-only listing stays allowed. |
| Recognized agent launch with permission checks disabled | Ask under `tg-sec-unguarded-agent`, including supported package runners. | Ordinary invocation and unrelated runner flags stay allowed. |

## Alternatives and limits

Matching command substrings would mistake data and option values for operations. Running Git or querying a cloud account for intent would change the trust boundary and introduce latency. Parsing the supported forms locally keeps the hook deterministic. A hidden path list can prompt even for a single file. This is an accepted cost of leaving it unread. Shell dialects and runtime expansion limit what this check can establish. The change makes no claim of complete shell coverage.

## Detailed implementation plan

1. In [the baseline](../../scripts/security-baseline.js) keep parsing and evaluation local. Combine the force and path checks into one Git finding per operation, retaining distinct findings for separate operations. Keep the existing return format for all callers.
2. In [the regression suite](../../tests/incident-gate-fixes.test.js) evaluate inert command strings. Check the decision, the expected approval gate and the absence of parser errors. Assert a single Git finding for plain, flagged, forced and revision-qualified checkouts. Run benign controls alongside the incident cases.
3. Keep the suite in `test:security-baseline` in [the manifest](../../package.json). Run the existing baseline and audit suites, the hard-block corpus and [package boundary tests](../../tests/package-boundary.test.js). Validate an unpacked size of at most 13,710,000 bytes and at most 853 files. The 10,000-byte increase in the branch budget accommodates the parser changes.
4. Hold release on a decision mismatch, duplicate approval for a single checkout, parser error, failed package check or required review. Revert this change together with its [release note](../../.changeset/incident-gate-fixes.md) if the controls regress. No data migration is necessary.
