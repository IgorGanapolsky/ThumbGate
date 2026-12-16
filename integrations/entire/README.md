# ThumbGate and Entire: Trail bridge (pilot)

Entire shows what agents did. ThumbGate decides what they are allowed to do. This bridge puts the two side by side on an Entire Trail.

## ThumbGate to Entire

`export` reads ThumbGate's local audit log and builds two request bodies for one change:

- **Trail findings.** Each call ThumbGate blocked (high), held for a person (medium), warned on (low) or that a person loosened (high) becomes one finding on the whole change, with the gate ID, the reason, the redacted command and the audit entry hash that `thumbgate audit-verify` checks.
- **A `thumbgate` check.** `success` when ThumbGate ran (anything it blocked did not run), `action_required` when a person loosened a rule during the change, `neutral` when ThumbGate recorded nothing. Entire's Checks gate can require it.

```sh
node integrations/entire/thumbgate-entire-bridge.js export --branch main --head-sha <full sha> (--session <id> | --since <ISO>) [--until <ISO>] [--no-command]
```

The check needs a change scope (`--session` or `--since`), so old rows never vouch for a commit ThumbGate did not see. With `--session`, an operator override in the window that has no session is still counted. Every finding body goes through ThumbGate's secret redactor before it leaves. It is a dry run: it prints the JSON. Add `--send` to start a review, publish the findings and report the check. `--send` needs `ENTIRE_API_BASE_URL`, `ENTIRE_REPO_ID`, `ENTIRE_TRAIL_NUMBER` and `ENTIRE_ACCESS_TOKEN` from an installed Entire plugin with `findings:write` and `checks:write`.

## Entire to ThumbGate

`import` reads a "list findings" response for a Trail and keeps open findings of medium or high severity from other reviewers. Each becomes a **candidate** rule with no pattern and status `needs-person`. Nothing is enforced from a candidate: a finding describes code, not a shell command, so a person writes the pattern and adds the rule to `.thumbgate/rules.json`. ThumbGate's own findings are skipped, so the bridge never loops.

```sh
node integrations/entire/thumbgate-entire-bridge.js import --findings <list-findings.json> --trail <number>
```

## Limits

- Request shapes follow Entire's plugin docs as read on 2026-12-16 (trail findings, report checks). Entire marks the plugin system as early access, so names may change. `--send` has only been tested against a local stand-in server, not against Entire.
- The audit log has no per-call ID. A security-baseline row is paired with the row just before it from the same session within 2 seconds; two concurrent calls in one session can pair wrongly.
- Entire sends no webhook for new findings, so the reverse direction reads findings when asked (for example on a `trail.updated` webhook).
- `.thumbgate/rules.json` comes from PR #6466, which is still in review.
