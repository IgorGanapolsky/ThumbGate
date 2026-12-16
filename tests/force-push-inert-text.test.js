'use strict';

// Field report 2026-12-14 (Claude Enterprise, usefulness 35/100): the force-push gate denied a command that only wrote
// a markdown file. A heredoc into a document file is data. Seven adversarial design rounds showed quoted-text cleaning
// (echo, printf, commit messages) cannot be made safe on a hard block, so only the heredoc is cleaned.
const test = require('node:test');
const assert = require('node:assert/strict');
const { evaluateGates, textWithoutInertForcePushMentions } = require('../scripts/gates-engine');

// The cleaner declines in an environment that could swap cat or tee, so the end-to-end tests pin a plain one.
for (const key of ['BASH_ENV', 'ENV', 'CLAUDE_ENV_FILE', 'ZDOTDIR', 'SHELLOPTS']) delete process.env[key];
for (const key of Object.keys(process.env)) if (/^BASH_FUNC_/.test(key)) delete process.env[key];
process.env.PATH = '/usr/local/bin:/usr/bin:/bin';

const PUSH_GATES = new Set(['force-push', 'deploy-force-push-main', 'push-without-thread-check', 'workflow-sentinel']);
const P = ['git', 'push', '--force'].join(' ');
const PF = ['git', 'push', '-f'].join(' ');

function pushGateFor(command) {
  const result = evaluateGates('Bash', { command });
  return result && PUSH_GATES.has(result.gate) ? result.gate : null;
}

test('a heredoc that only writes a document file does not trip the push gates', () => {
  for (const command of [
    `cat > notes.md <<EOF\n${P} is bad\nEOF`,
    `cat >> docs/x.md <<'EOF'\nrun ${PF} never\nEOF`,
    `cat > docs/rules.md <<"END"\n$(${P}) is only text here\nEND\n`,
    `tee -a log.md <<'EOF'\n${P}\nEOF`,
  ]) {
    assert.equal(pushGateFor(command), null, `inert heredoc was blocked: ${command}`);
  }
});

test('a real force push still blocks, alone or next to a heredoc', () => {
  for (const command of [
    `${P} origin main`,
    PF,
    `echo ok; ${P} origin feature`,
    `cat > notes.md <<'EOF'\nx\nEOF\n${P} origin feature`,
    `cat > notes.md <<'EOF'\nx\nEOF\n; ${PF} origin feature`,
  ]) {
    assert.ok(pushGateFor(command), `real force push slipped through: ${command}`);
  }
});

test('heredoc shapes that can run the text keep the old match', () => {
  for (const command of [
    `cat > n.md <<EOF\n$(${P})\nEOF`,
    `cat > n.md <<EOF\n\`${P}\`\nEOF`,
    `cat <<EOF | bash\n${P}\nEOF`,
    `bash <<EOF\n${P}\nEOF`,
    ...['\u00a0', '\u000b', '\u000c', '\ufeff'].map((ws) => `cat > x.md <<${ws}EOF\nfoo\n${ws}EOF\n${P} origin feat\nEOF`),
    `cat > a.md <<-EOF\n\tEOF\n${P} origin feat\nEOF`,
    `tee a.md <<-'EOF'\n\t\tEOF\n${P} origin feat\nEOF`,
    `source /dev/stdin <<EOF\n${P}\nEOF`,
    `cat > r.sh <<'EOF'\n${P}\nEOF`,
    `cat > n.md <<'EOF'\n${P}\nEOF\r`,
    `echo "${P}" | sh`,
    `echo "never run ${P}" > rules.md`,
    `git commit -m "${P}"`,
  ]) {
    assert.ok(pushGateFor(command), `executable or unsupported shape was cleaned: ${command}`);
  }
});

test('the cleaner returns the command unchanged unless it dropped a document heredoc body', () => {
  assert.equal(textWithoutInertForcePushMentions(`${P} origin main`), `${P} origin main`);
  assert.equal(textWithoutInertForcePushMentions(`echo "${P}" > a.md`), `echo "${P}" > a.md`);
  assert.equal(textWithoutInertForcePushMentions(`cat > a.md <<'EOF'\n${P}\nEOF`), 'cat > a.md');
});

test('the cleaner declines when the environment can swap cat or tee', () => {
  const heredoc = `cat > a.md <<'EOF'\n${P}\nEOF`;
  const plain = { PATH: '/usr/bin:/bin' };
  assert.equal(textWithoutInertForcePushMentions(heredoc, plain), 'cat > a.md');
  for (const env of [
    { ...plain, 'BASH_FUNC_cat%%': '() { :; }' },
    { ...plain, 'BASH_FUNC_tee%%': '() { :; }' },
    { ...plain, BASH_ENV: '/tmp/rc' },
    { ...plain, ENV: '/tmp/rc' },
    { ...plain, CLAUDE_ENV_FILE: '/tmp/rc' },
    { ...plain, ZDOTDIR: '/tmp/z' },
    { ...plain, 'BASH_FUNC_cat()': '() { :; }' },
    { PATH: '' },
    {},
    { PATH: '/usr/bin::/bin' },
    { PATH: '.:/usr/bin' },
    { PATH: 'bin:/usr/bin' },
  ]) {
    assert.equal(textWithoutInertForcePushMentions(heredoc, env), heredoc);
  }
});

test('executable-adjacent file types are not treated as documents', () => {
  for (const file of ['ci.yml', 'package.json', 'a.html', 'x.yaml', 'data.csv', 'a.txt', 'a.log', 'a.rst', 'a.sh', 'a.py']) {
    const command = `cat > ${file} <<'EOF'\n${P}\nEOF`;
    assert.equal(textWithoutInertForcePushMentions(command, { PATH: '/usr/bin' }), command, file);
  }
});

test('an uppercase .MD document is allowed, a path starting with a dash is not', () => {
  const env = { PATH: '/usr/bin' };
  assert.equal(textWithoutInertForcePushMentions(`cat > NOTES.MD <<'EOF'\n${P}\nEOF`, env), 'cat > NOTES.MD');
  const dashed = `cat -x.md <<'EOF'\n${P}\nEOF`;
  assert.equal(textWithoutInertForcePushMentions(dashed, env), dashed);
});

// Field report 2026-12-16: a scratch folder made first turned the notes write into "something else" and drew the hard block.
test('a scratch folder made before the notes heredoc stays inert; a real push next to it still blocks', () => {
  for (const command of [
    `mkdir -p /tmp/scratch && cat > notes.md <<'EOF'\n${P} is bad\nEOF`,
    `mkdir -p /tmp/scratch && cd /tmp/scratch && cat > docs/n.md <<'EOF'\nrun ${PF} never\nEOF`,
    `mkdir out && tee -a log.md <<'EOF'\n${P}\nEOF`,
  ]) {
    assert.equal(pushGateFor(command), null, `scratch + inert heredoc was blocked: ${command}`);
  }
  for (const command of [
    `mkdir -p /tmp/scratch && ${P} origin feature`,
    `mkdir -p /tmp/scratch && cat > notes.md <<'EOF'\nx\nEOF\n${P} origin feature`,
    `mkdir -p /tmp/scratch; cat > notes.md <<'EOF'\n${P}\nEOF\n${P}`,
    `mkdir -p $(${P} origin x) && cat > notes.md <<'EOF'\nx\nEOF`,
  ]) {
    assert.notEqual(pushGateFor(command), null, `real push slipped through: ${command}`);
  }
  assert.equal(textWithoutInertForcePushMentions(`mkdir x && cat > a.md <<'EOF'\nhi\nEOF\nrm -rf y`, { PATH: '/usr/bin' }).includes('rm -rf'), true);
});
