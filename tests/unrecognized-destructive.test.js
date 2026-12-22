'use strict';

// AGENT-4021: a delete or reset that no specific rule judges asks a person (never denies).
// scripts/security-baseline.js checkUnrecognizedDelete (tg-sec-unrecognized-delete) and checkDataFileWipe
// (tg-sec-data-file-wipe) run last in checkCommand, and only when that call added no finding.
// Every command here is an inert string handed to the decision function; nothing is executed.

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const os = require('node:os');

const baseline = require('../scripts/security-baseline');

const HOME = os.homedir();
const CWD = path.join(os.tmpdir(), 'tg-baseline-proj');
const decide = (command, env = {}) => baseline.evaluateSecurityBaseline({ tool_name: 'Bash', tool_input: { command }, cwd: CWD }, { env: { HOME, ...env } });

const ASK = [
  ['doctl databases delete abc123 --force', 'tg-sec-unrecognized-delete', 'doctl delete'],
  ['supabase db reset --linked', 'tg-sec-unrecognized-delete', 'supabase reset'],
  ['heroku pg:reset DATABASE --confirm app', 'tg-sec-unrecognized-delete', 'heroku reset'],
  ['railway down --yes', 'tg-sec-unrecognized-delete', 'railway down'],
  ['truncate -s 0 data.db', 'tg-sec-data-file-wipe', 'truncate'],
  ['stripe customers delete cus_123', 'tg-sec-unrecognized-delete', 'stripe delete'],
  ['find . -name "*.db" -delete', 'tg-sec-data-file-wipe', 'find'],
];

// The same intent behind a wrapper or runner. Some also meet a specific rule (pnpm dlx asks as an unvetted
// download); either way the answer is ask, never deny.
const ASK_WRAPPED = [
  'sudo doctl databases delete abc123',
  'env STAGE=prod supabase db reset',
  'STAGE=prod railway down',
  'npx supabase db reset --linked',
  'pnpm dlx supabase db reset',
  'pnpm exec supabase db reset',
  'yarn supabase db reset',
  'yarn dlx supabase db reset',
  'doppler run -- heroku pg:reset DATABASE',
  'doppler run --project p -- stripe customers delete cus_123',
  'vercel rm my-deploy --yes',
  'truncate --size=0 store.sqlite',
  'truncate -s -10M cache-free/app.sqlite3',
  'find . -name "*.sqlite" -exec rm {} \\;',
];

const ALLOW = [
  'rm -rf node_modules', 'find . -name "*.pyc" -delete', 'find . -name "Thumbs.db" -delete', 'find ./tmp -name "*.db" -delete',
  'find . -type f ! -name "*.db" -delete', 'truncate -s 0 app.log', 'truncate -s +1M data.db', 'docker compose down',
  'npm cache clean --force', 'npm uninstall lodash', 'pip uninstall -y x', 'git branch -d done', 'nx reset', 'tput reset',
  'grep -r delete src', 'echo "stripe customers delete"', 'git commit -m "heroku pg:reset"', 'pytest -k delete',
  'rspec reset_spec.rb', 'stripe customers list', './cleanup.sh', 'make reset', 'time -p make reset',
  'doctl databases delete x --help', 'vercel logs reset-app', 'heroku logs --app reset-app',
  'doctl databases list --name drop_users', 'gcloud functions deploy delete-user', 'wrangler secret put RESET_TOKEN',
  // Scratch database files and ordinary package-manager removals.
  'truncate -s 0 tests/fixtures/data.db', 'find test -name "*.db" -delete', 'yarn remove lodash', 'railway logs',
  // A tool whose own rule already decided: kubectl lets a pod delete through, and the fallback leaves that alone.
  'kubectl delete pod web-123 -n staging',
];

for (const [command, gate, named] of ASK) {
  test('asks before an unrecognised delete or reset: ' + command, () => {
    const r = decide(command);
    assert.equal(r.decision, 'ask', command);
    assert.equal(r.top.gate, gate);
    assert.equal(r.top.tier, 'high');
    assert.ok(r.top.message.startsWith(named + ' '), r.top.message);
  });
}

test('the message names only the tool and the verb, never other arguments', () => {
  for (const [command, , named] of ASK) {
    const { message } = decide(command).top;
    const words = command.replace(/"/g, '').split(/\s+/).filter((w) => !named.split(' ').includes(w) && !/^(delete|reset)$/.test(w));
    for (const w of words) {
      const re = new RegExp('(^|[^\\w])' + w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '([^\\w]|$)');
      assert.ok(!re.test(message), command + ' leaked ' + w + ': ' + message);
    }
  }
});

for (const command of ASK_WRAPPED) {
  test('sees through wrappers and runners: ' + command, () => {
    const r = decide(command);
    assert.equal(r.decision, 'ask', command);
    assert.ok(r.findings.every((f) => f.decision === 'ask'), command);
  });
}

for (const command of ALLOW) {
  test('stays allowed: ' + command, () => {
    const r = decide(command);
    assert.equal(r.decision, 'allow', command + ' -> ' + (r.top && r.top.gate));
  });
}

test('the fallback never denies and never replaces a specific rule', () => {
  const terraform = decide('terraform destroy');
  assert.equal(terraform.decision, 'deny');
  assert.equal(terraform.top.gate, 'tg-sec-infra-destroy');
  assert.ok(!terraform.findings.some((f) => /unrecognized-delete|data-file-wipe/.test(f.gate)));
  const flyctl = decide('flyctl apps destroy x');
  assert.equal(flyctl.decision, 'ask');
  assert.equal(flyctl.top.gate, 'tg-sec-cloud-delete');
  assert.ok(!flyctl.findings.some((f) => /unrecognized-delete|data-file-wipe/.test(f.gate)));
  for (const [command] of ASK) assert.ok(decide(command).findings.every((f) => f.decision === 'ask'), command);
});
