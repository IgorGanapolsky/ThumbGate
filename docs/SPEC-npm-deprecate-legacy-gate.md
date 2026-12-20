# Proposal: Deprecate legacy npm releases predating pre-action enforcement

> **Spec status:** Draft — proposal only; no npm registry action is authorized by this document.  
> **Author:** Repository maintainers  
> **Date:** 2026-12-19

---

## Problem

Older published `thumbgate` releases predate the documented real pre-action enforcement baseline. An installation of one of those versions may complete successfully and leave a consumer believing ThumbGate is present, while providing no pre-action interception for the consumer's proposed tool calls. That is a mismatch between installation success and the enforcement behavior users may expect.

The repository's current source of truth, [`docs/ENFORCEMENT-COVERAGE.md`](ENFORCEMENT-COVERAGE.md), describes the actual coverage by host and distinguishes hard pre-tool-use enforcement from advisory and feedback-capture-only integrations. It also explicitly cautions that ThumbGate does not block every call. The existing CI check **`Pinned thumbgate versions exist on npm`** is evidence that version pins are a live concern: published versions are referenced by consumers and need a clear signal when they are legacy.

This proposal is limited to adding npm deprecation metadata for legacy versions. It does not propose removing package contents, changing runtime behavior, or changing any repository code.

## Technical plan

### Proposed target range

**On hold. There is no verified npm cutoff.** The [npm registry](https://registry.npmjs.org/thumbgate) listed `1.93.0` as the latest release on December 20, 2026. Neither the original candidate `1.102.1` nor this revision’s source version `1.103.0` appeared in the published version list. The old range would include the latest npm release.

The [documented coverage](ENFORCEMENT-COVERAGE.md) describes behavior to verify. Before reconsidering the proposal, identify the first published artifact that meets that baseline, verify a working upgrade path, and enumerate affected versions. Exclude the verified replacement and any releases that must be retained. Keep the provider hold in effect. A source version change alone cannot establish a safe cutoff.

### Mechanism and effect

The examples below use a placeholder for an individually verified release. They require a new review and owner authorization after the hold is lifted.

```sh
npm deprecate 'thumbgate@<affected-version>' "Legacy ThumbGate release predates the documented enforcement baseline. ThumbGate is an open-source, local-first policy and observability layer that evaluates proposed tool calls in an agent pre-action hook, allowing, warning, or denying; it remembers thumbs-down feedback so repeat mistakes are flagged before running. It does not block every call."
```

`npm deprecate` does **not** unpublish a release or break existing installs. It adds a deprecation warning shown when the affected version is installed and on the package's npm page. The warning is informational; it does not retrofit pre-action interception into an already-installed or legacy package.

### Exact proposed deprecation message

> Legacy ThumbGate release predates the documented enforcement baseline. ThumbGate is an open-source, local-first policy and observability layer that evaluates proposed tool calls in an agent pre-action hook, allowing, warning, or denying; it remembers thumbs-down feedback so repeat mistakes are flagged before running. It does not block every call.

The wording describes a policy and observability layer, not a sandbox, firewall, or containment boundary. It does not claim that every tool call is blocked. Enforcement is available only where the configured hook is active; actual coverage and limitations remain as documented in `docs/ENFORCEMENT-COVERAGE.md`.

### Rollback

To restore an undeprecated state for each affected version, clear the deprecation message:

```sh
npm deprecate 'thumbgate@<affected-version>' ""
```

This only clears npm's warning metadata; it is not an unpublish or package replacement.

### Verification plan (owner-run only)

After Igor has approved and carried out the registry action, verify each item using a representative affected published version and the proposed boundary version:

1. **Inspect npm metadata:** run `npm view 'thumbgate@<affected-version>' version deprecated` for an affected version and `npm view 'thumbgate@<verified-replacement>' version deprecated` for the boundary. Capture the output; the affected version should show the exact message above, while the boundary version should not be deprecated by this action.
2. **Clean-cache install:** in a temporary project and with a new cache, install an actual published version in the reviewed set and confirm the warning appears without the install being rejected:

   ```sh
   tmp="$(mktemp -d)"
   npm --cache "$tmp/cache" --prefix "$tmp/project" install 'thumbgate@<affected-version>'
   ```

   Replace `<affected-version>` with a real version in the reviewed set. The installation is a verification step, not part of this PR.
3. **Already-installed package:** record `npm ls thumbgate --depth=0` and the installed `node_modules/thumbgate` contents before and after the registry metadata change; confirm the existing local package/version and contents are unchanged. `npm deprecate` changes registry metadata, not local `node_modules`.
4. **Rollback check, if Igor elects to roll back:** clear the message using the command above, then repeat `npm view` for an affected version and confirm the deprecation field is empty.

No npm view, install, deprecate, publish, or dist-tag command was run to prepare this proposal.

### Owner gating

A registry deprecation requires Igor's npm credentials and is Igor's decision alone. The proposal and pull request do not authorize execution. **No agent executes the deprecation, rollback, or any other npm registry mutation.** Execution is gated on Igor's explicit decision after reviewing the target range, the published artifact boundary, and the warning text.

## Alternatives rejected

| Alternative | Reason for rejection |
| --- | --- |
| Unpublish legacy versions | More disruptive than needed and can break installs or dependency resolution; deprecation metadata provides a warning while leaving versions available. |
| Change runtime code or republish as part of this action | Outside this documentation-only proposal; a code change would not update already-published legacy artifacts. |
| Deprecate every version below the source version | This would include the latest npm release without a verified replacement. |

## Enumerated files

### Created files
- `docs/SPEC-npm-deprecate-legacy-gate.md`

### Modified files
- None.

### Test files
- None; this change is documentation only.

## Acceptance checks

- [ ] The only repository change is this documentation file.
- [ ] The package name, current version, enforcement coverage, and CI pinning concern are described without asserting that legacy installs gain interception.
- [ ] For each affected version, Igor verifies the published replacement and the baseline mapping before deciding on any registry action.
- [ ] The exact deprecation message, non-destructive effect, rollback, and owner-run verification steps are documented.
- [ ] Igor alone decides whether to use npm credentials; no agent executes any registry operation.
- [ ] Documentation is reviewed for accuracy. No CI or test result is claimed by this proposal.
