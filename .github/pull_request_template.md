Agent-Owner:
<!-- Use a short agent alias. Keep responsibility through CI, Entire review, merge verification or documented closure. -->

## Linear

- `Closes AGENT-123` if this PR finishes a Linear issue, `Part of AGENT-123` if it only advances one. Delete this section when no issue exists. Linear links the PR and moves the issue when the key is in the title, branch or body; do not file a new issue just to get a key.

## What Changed

- Summarize the user-facing or operator-facing outcome.
- List the smallest set of important files that carry the change.

## Why

- State the business outcome or reliability gain.
- Note any explicit non-goals or untouched areas.

## Verification

```bash
npm test
npm run test:coverage
npm run prove:adapters
npm run prove:automation
npm run self-heal:check
```

- Paste the exact commands you ran.
- Mark any intentionally skipped command and why.

## Evidence

- Link CI run(s), proof artifacts, screenshots, or report paths.
- Include `docs/VERIFICATION_EVIDENCE.md` updates when behavior changed.

## Risks

- Describe follow-up risks, rollout caveats, or external dependencies.
