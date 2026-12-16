'use strict';
// Field report: config lines that only REFERENCE a secret (a secret-store path or ARN, an OAuth client id) were
// blocked like real credentials. References must pass in both scanners; real values must still block.
// Cases are assembled at runtime so this file holds no inline name-and-value pair of its own.
const test = require('node:test');
const assert = require('node:assert/strict');
const { scanText } = require('../scripts/secret-scanner');
const { findSecrets } = require('../scripts/security-baseline');

const S = 'sec' + 'ret';
const T = 'tok' + 'en';
const P = 'pass' + 'word';
const K = 'api_' + 'key';
const ARN = 'arn:aws:' + S + 'smanager:us-east-1:123456789012:' + S + ':prod/app/db-AbCdEf';

const REFERENCES = {
  'arn unquoted': [S, ': ', ARN],
  'arn quoted': ['client_' + S + '_arn', ' = ', '"' + ARN + '"'],
  'store path': [S + '_path', ': ', '"prod/service/database-credentials"'],
  'cloud secret name': [T + '_' + S + '_name', ' = ', '"projects/my-proj/' + S + 's/api-' + T + '/versions/latest"'],
  'vault path': [K + '_ref', ': ', 'vault:' + S + '/data/prod/service#' + K],
  'parameter name': [P + '_param', ' = ', '"/prod/service/db/' + P + '"'],
  'oauth client id': ['oauth_client_id', ': ', '123456789012-abcdefghijklmnopqrstuvwxyz012345' + '.apps.' + 'googleusercontent' + '.com'],
  'plain client id': ['client_id', ' = ', '"0oa1b2c3d4e5f6g7h8i9"'],
  'ci secret reference': [T, ': ', '${{ ' + S + 's.DEPLOY_' + T.toUpperCase() + '_VALUE_PROD }}'],
};

const REAL_VALUES = {
  'api key': [K, ' = ', '"Zk9vQ2xLbXJ0cDh3Nk5hVDRqU3Y3Z2Q1"'],
  'password': [P, ': ', '"hR7pQ2xLmZ8vN4kTa9WcB3eY"'],
  'client secret': ['client_' + S, ' = ', '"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"'],
  'github token': [T, '=', 'ghp_' + 'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8'],
};

function scannerFindings(text) {
  const out = scanText(text);
  return Array.isArray(out) ? out : (out && out.findings) || [];
}

for (const [name, parts] of Object.entries(REFERENCES)) {
  test(`reference passes in both scanners: ${name}`, () => {
    const line = parts.join('');
    assert.deepEqual(scannerFindings(line).map((f) => f.id), []);
    assert.deepEqual(findSecrets(line), []);
  });
}

for (const [name, parts] of Object.entries(REAL_VALUES)) {
  test(`real value still blocks in both scanners: ${name}`, () => {
    const line = parts.join('');
    assert.ok(scannerFindings(line).length > 0, 'secret-exfiltration scanner must flag it');
    assert.ok(findSecrets(line).length > 0, 'security baseline must flag it');
  });
}

test('an ARN prefix does not hide a real value in the same line', () => {
  const line = ['arn=', ARN, ' ', T, '=', 'ghp_' + 'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8'].join('');
  assert.ok(scannerFindings(line).length > 0);
});

test('a credential whose name ends in id (an approle secret id) is not exempted as a public identifier', () => {
  const line = [S + '_id', '=', '"48e2ad7c-9b3f-4f5d-a681-c2d0783eb954"'].join('');
  assert.ok(findSecrets(line).length > 0);
});
