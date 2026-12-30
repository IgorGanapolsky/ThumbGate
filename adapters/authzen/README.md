# OpenID AuthZEN 1.0 PDP Adapter (`adapters/authzen/`)

Spec-compliant [OpenID Foundation AuthZEN Authorization API 1.0](https://openid.net/wg/authzen/) Policy Decision Point (PDP) adapter backed by ThumbGate's deterministic pre-action gate engine.

## Endpoints & Payloads
- **Discovery (`GET /.well-known/authzen-configuration`):** `buildDiscoveryDocument(baseUrl)` returns `policy_decision_point`, `access_evaluation_endpoint`, and `access_evaluations_endpoint`.
- **Single Evaluation (`POST /access/v1/evaluation`):** `evaluateAuthzenRequest({ subject, resource, action, context })` returns `{ decision: true | false, context: { reason, gate_id, action, adapter, offline } }`.
- **Batch Evaluations (`POST /access/v1/evaluations`):** `evaluateAuthzenBatch({ subject, resource, action, context, evaluations, options })` supports `execute_all`, `deny_on_first_deny`, and `permit_on_first_permit` semantics.

## Programmatic Usage

```js
const {
  buildDiscoveryDocument,
  evaluateAuthzenRequest,
  evaluateAuthzenBatch,
} = require('thumbgate/adapters/authzen/pdp');

const verdict = evaluateAuthzenRequest({
  subject: { type: 'agent', id: 'claude-code-ci' },
  action: { name: 'Bash' },
  resource: { type: 'shell_command', id: 'git push --force origin main' },
  context: { cwd: '/repo' },
});
// -> { decision: false, context: { reason: '...', gate_id: '...', ... } }
```
