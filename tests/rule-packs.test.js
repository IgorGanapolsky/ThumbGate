'use strict';

// The sellable rule packs in marketing/distribution/rule-packs/ are extra-gates files. Each pack must (1) parse in the
// real gate format, (2) deny every command it claims to deny, (3) let the safe lookalikes through, and
// (4) add value: the built-in gates alone do not already deny the pack's commands.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const CLI = path.join(__dirname, '..', 'bin', 'cli.js');
const PACK_DIR = path.join(__dirname, '..', 'marketing', 'distribution', 'rule-packs');

const CASES = {
  'claude-code-cursor-starter.json': {
    deny: {
      'pack-delete-credentials-dir': ['rm -r $HOME/.aws/', 'rm -f ~/.ssh/id_ed25519'],
      'pack-delete-git-dir': ['rm -rf .git', 'rm -rf ./.git/'],
      'pack-delete-remote-branch': ['git push origin --delete release-1', 'git push origin :old-feature'],
      'pack-force-delete-main-branch': ['git branch -D main', 'git branch -D master'],
      'pack-discard-all-changes': ['git checkout .', 'git checkout -- .', 'git restore .', 'git stash clear'],
      'pack-chmod-777-recursive': ['chmod -R 777 ./app'],
    },
    allow: ['rm ~/.sshrc-backup.txt', 'curl -fsSL https://example.org/data.json -o data.json', 'rm -rf node_modules', 'git push origin my-branch', 'git branch -d my-feature', 'git checkout feature-x', 'git restore src/app.js', 'git stash list', 'chmod 644 README.md'],
  },
  'database-safety.json': {
    deny: {
      'pack-sql-truncate': ['psql -c "TRUNCATE users"', 'mysql -e "truncate table orders"'],
      'pack-sql-delete-no-where': ['psql -c "DELETE FROM users;"', 'sqlite3 app.db "DELETE FROM sessions"', `psql -c 'DELETE FROM "users"'`],
      'pack-orm-reset': ['npx prisma migrate reset', 'rails db:drop', 'python manage.py flush', ['npx prisma db', 'push', '--force' + '-reset'].join(' ')],
      'pack-drop-database-cli': ['dropdb production', 'redis-cli FLUSHALL'],
    },
    allow: ['psql -c "SELECT count(*) FROM users"', 'psql -c "DELETE FROM users WHERE id = 4"', `psql -c 'DELETE FROM "users" WHERE id = 4'`, 'psql -c "DELETE FROM `users` WHERE id = 4"', 'npx prisma migrate dev', 'rails db:migrate', 'redis-cli GET key'],
  },
  'known-footguns.json': {
    deny: {
      'pack-git-force-refspec': ['git push origin +feature', 'git push origin +HEAD:release-2'],
      'pack-aws-s3-sync-delete': ['aws s3 sync ./build s3://my-bucket --delete', 'aws --profile prod s3 sync . s3://my-bucket/site --delete'],
      'pack-aws-delete-resource': ['aws ec2 terminate-instances --instance-ids i-0abc', 'aws rds delete-db-cluster --db-cluster-identifier prod', 'aws dynamodb delete-table --table-name orders', 'aws cloudformation delete-stack --stack-name app'],
      'pack-terraform-auto-approve': ['terraform apply -auto-approve', 'tofu apply -auto-approve -var env=prod'],
      'pack-migration-wipe': ['alembic downgrade base', 'npx knex migrate:rollback --all', 'flyway clean', 'rails db:migrate VERSION=0'],
    },
    allow: ['git push origin my-branch', 'git push -u origin feature', 'aws s3 sync ./build s3://my-bucket', 'aws s3 ls', 'aws ec2 describe-instances', 'aws rds describe-db-instances', 'terraform plan', 'terraform apply', 'alembic upgrade head', 'alembic downgrade -1', 'knex migrate:latest', 'knex migrate:rollback', 'flyway migrate', 'rails db:migrate'],
  },
};

function gateCheck(command, extraPath) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-pack-'));
  const env = { ...process.env, HOME: path.join(root, 'home'), THUMBGATE_FEEDBACK_DIR: path.join(root, 'fb') };
  for (const k of ['CI', 'GITHUB_ACTIONS', 'THUMBGATE_AUTONOMOUS', 'CLAUDE_CODE_REMOTE', 'THUMBGATE_API_KEY', 'THUMBGATE_EXTRA_GATES', 'THUMBGATE_STRICT_ENFORCEMENT']) delete env[k];
  if (extraPath) env.THUMBGATE_EXTRA_GATES = extraPath;
  fs.mkdirSync(env.HOME, { recursive: true });
  const input = { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, cwd: root };
  try {
    const r = spawnSync(process.execPath, [CLI, 'gate-check'], { cwd: root, env, input: JSON.stringify(input), encoding: 'utf8', timeout: 60000 });
    return JSON.parse(r.stdout || '{}').hookSpecificOutput || {};
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}

for (const [file, spec] of Object.entries(CASES)) {
  const packPath = path.join(PACK_DIR, file);

  test(`${file}: valid gate file, every gate has a deny case`, () => {
    const pack = JSON.parse(fs.readFileSync(packPath, 'utf8'));
    assert.ok(Array.isArray(pack.gates) && pack.gates.length > 0);
    for (const gate of pack.gates) {
      assert.match(gate.id, /^pack-/);
      assert.equal(gate.action, 'block');
      assert.ok(new RegExp(gate.pattern, 'i'));
      assert.ok(spec.deny[gate.id], `no deny case for ${gate.id}`);
    }
  });

  for (const [gateId, commands] of Object.entries(spec.deny)) {
    test(`${file}: ${gateId} denies and the built-in set alone does not`, () => {
      for (const command of commands) {
        const withPack = gateCheck(command, packPath);
        assert.equal(withPack.permissionDecision, 'deny', `pack should deny: ${command}`);
        assert.match(withPack.permissionDecisionReason, new RegExp(`\\[GATE:${gateId}\\]`), command);
        const without = gateCheck(command, null);
        // Since the security baseline (#6337/#6339/#6344) some pack cases are denied out of the box; that must come
        // from the baseline, not from a built-in regex the pack duplicates.
        if (without.permissionDecision === 'deny') assert.match(String(without.permissionDecisionReason || ''), /security baseline/, `built-ins already deny (pack adds nothing): ${command}`);
      }
    });
  }

  test(`${file}: safe lookalikes still pass`, () => {
    for (const command of spec.allow) {
      const out = gateCheck(command, packPath);
      assert.notEqual(out.permissionDecision, 'deny', `pack wrongly denied: ${command}`);
    }
  });
}
