# ThumbGate for Delta desktop (experimental)

This opt-in extension checks proposed `terminal` commands before execution. It targets
[Delta Extension API 0.1](https://delta.dev/docs/extensions/api-reference) and Node.js 22+.
The tests simulate Delta's hook. Desktop behavior remains unverified.

## Try it locally

From a trusted ThumbGate source checkout, run `node --test tests/delta-adapter.test.js`
to exercise the hook without installing anything. For an optional desktop trial,
`delta extension install ./adapters/delta` adds the local folder. Keep the checkout
in place and outside agent-writable workspaces. [Delta extensions](https://delta.dev/docs/extensions/overview)
run with your user permissions. The adapter depends on the adjacent ThumbGate source
tree and is excluded from the npm package.

## What the hook checks

The worker checks command text with ThumbGate's heuristic secret scanner and
[security baseline](../../scripts/security-baseline.js), using Delta's working directory.
It never runs the command. A policy denial, a detected inline secret, or a request
for human approval blocks the call with a fixed message. The API has no approval
handshake. An allow or warning leaves the decision to Delta and any other handlers.
Malformed input, commands over 65,536 characters, unexpected results, worker failures
and checks exceeding four seconds block the call.

Status polls and stops on an existing shell pass through. Interactive input to
an existing shell is blocked because a fragment has no standalone command context.
PowerShell, file tools and MCP calls pass through untouched. This experiment skips
the full CLI hook, learned rules, command history and dashboard receipts.
