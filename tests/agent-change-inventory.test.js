'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { inventory, sbomToCbom, buildEvidencePack, renderEvidencePack } = require('../scripts/agent-change-inventory');
const t = (name, fn) => test(name, fn);
const recs = [
  { agent: 'claude-code', tool: 'Bash', gate: 'secret-exfiltration', decision: 'deny', command: 'cat .env', timestamp: '2026-12-21T00:00:00Z' },
  { agent: 'kiro', tool: 'Bash', gate: 'crypto-touch', decision: 'allow', command: 'openssl genrsa -out key.pem 2048', timestamp: '2026-12-21T00:01:00Z' },
  { tool: 'Bash', gate: 'force-push', decision: 'override', command: 'git push --force' },
];
t('inventory counts + provenance', () => { const i = inventory(recs); assert.equal(i.total, 3); assert.equal(i.cryptoTouching, 1); assert.equal(i.cryptoTouchingAllowed, 1); assert.equal(i.unattributed, 1); assert.equal(i.provenanceCompletePct, 66.7); });
t('sbom->cbom flags crypto components only', () => { const c = sbomToCbom({ components: [{ name: 'openssl', version: '3.0' }, { name: 'lodash', version: '4' }] }); assert.equal(c.cryptoComponents.length, 1); assert.match(c.disclaimer, /Not a CBOM certification/); });
t('evidence pack fingerprint stable + disclaimer', () => { const a = buildEvidencePack(recs, { generatedAt: '2026-12-21T00:00:00Z' }); const b = buildEvidencePack(recs, { generatedAt: '2026-12-21T00:00:00Z' }); assert.equal(a.fingerprint, b.fingerprint); assert.match(a.disclaimer, /Not certification/); assert.equal(a.remediation[0].priority, 1); });
t('render has no secret + fingerprint line', () => { const s = renderEvidencePack(buildEvidencePack(recs)); assert.match(s, /only fingerprints leave/); assert.doesNotMatch(s, /sk_live_/); });
t('crypto matching is boundary aware and ends are not override grants', () => {
  const c = sbomToCbom({ components: [{ name: 'string-width' }, { name: 'image-size' }, { name: 'age' }, { name: 'node-forge' }] });
  assert.deepEqual(c.cryptoComponents.map((x) => x.name).sort(), ['age', 'node-forge']);
  assert.equal(inventory([{ decision: 'override-expired' }, { decision: 'override-ended' }, { decision: 'override' }]).overrides, 1);
});
t('edit of a key file and warned crypto commands count as permitted; tiny gaps still remediate', () => {
  const i = inventory([{ agent: 'a', tool: 'Edit', gate: 'g', decision: 'allow', toolInput: { file_path: 'key.pem' }, ts: 'x' }, { agent: 'a', gate: 'g', decision: 'warn', command: 'openssl x', ts: 'x' }]);
  assert.equal(i.cryptoTouchingAllowed, 2);
  const many = Array.from({ length: 2000 }, () => ({ agent: 'a', gate: 'g', decision: 'allow', ts: 'x' })).concat([{ agent: 'a', gate: 'g', decision: 'allow' }]);
  assert.ok(buildEvidencePack(many).remediation.some((r) => r.priority === 4));
});
t('record contents change the fingerprint and secrets are redacted', () => {
  const secret = 'sk_live_' + 'a1B2c3D4e5F6g7H8i9J0k1L2';
  const a = buildEvidencePack([{ agent: 'a', gate: 'g', decision: 'allow', ts: '1', command: `curl -H "Authorization: ${secret}"` }], { generatedAt: 'x' });
  const b = buildEvidencePack([{ agent: 'b', gate: 'g', decision: 'allow', ts: '1', command: `curl -H "Authorization: ${secret}"` }], { generatedAt: 'x' });
  assert.notEqual(a.fingerprint, b.fingerprint);
  assert.doesNotMatch(JSON.stringify(a), /sk_live_a1B2c3/);
});
