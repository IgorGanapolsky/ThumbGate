'use strict';
const assert = require('node:assert');
const { inventory, sbomToCbom, buildEvidencePack, renderEvidencePack } = require('../scripts/agent-change-inventory');
let pass = 0; const t = (name, fn) => { fn(); pass++; console.log('ok', name); };
const recs = [
  { agent: 'claude-code', tool: 'Bash', gate: 'secret-exfiltration', decision: 'deny', command: 'cat .env', timestamp: '2026-12-21T00:00:00Z' },
  { agent: 'kiro', tool: 'Bash', gate: 'crypto-touch', decision: 'allow', command: 'openssl genrsa -out key.pem 2048', timestamp: '2026-12-21T00:01:00Z' },
  { tool: 'Bash', gate: 'force-push', decision: 'override', command: 'git push --force' },
];
t('inventory counts + provenance', () => { const i = inventory(recs); assert.equal(i.total, 3); assert.equal(i.cryptoTouching, 1); assert.equal(i.cryptoTouchingAllowed, 1); assert.equal(i.unattributed, 1); assert.equal(i.provenanceCompletePct, 66.7); });
t('sbom->cbom flags crypto components only', () => { const c = sbomToCbom({ components: [{ name: 'openssl', version: '3.0' }, { name: 'lodash', version: '4' }] }); assert.equal(c.cryptoComponents.length, 1); assert.match(c.disclaimer, /Not a CBOM certification/); });
t('evidence pack fingerprint stable + disclaimer', () => { const a = buildEvidencePack(recs, { generatedAt: '2026-12-21T00:00:00Z' }); const b = buildEvidencePack(recs, { generatedAt: '2026-12-21T00:00:00Z' }); assert.equal(a.fingerprint, b.fingerprint); assert.match(a.disclaimer, /Not certification/); assert.equal(a.remediation[0].priority, 1); });
t('render has no secret + fingerprint line', () => { const s = renderEvidencePack(buildEvidencePack(recs)); assert.match(s, /only fingerprints leave/); assert.doesNotMatch(s, /sk_live_/); });
console.log(`${pass}/4 pass`);
