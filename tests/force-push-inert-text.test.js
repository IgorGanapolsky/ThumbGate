'use strict';

// Field report 2026-12-14 (Claude Enterprise, usefulness 35/100): the force-push gate denied a command that only wrote
// a markdown file. Words inside a heredoc body or the quoted text of echo/printf/gh/git commit are not a push.
// The cleaner is an allow-list: every shape below that could run the text must still deny.
const test = require('node:test');
const assert = require('node:assert/strict');
const { evaluateGates, textWithoutInertForcePushMentions } = require('../scripts/gates-engine');

const PUSH_GATES = new Set(['force-push', 'deploy-force-push-main', 'push-without-thread-check', 'workflow-sentinel']);
const P = ['git', 'push', '--force'].join(' ');
const PF = ['git', 'push', '-f'].join(' ');

function pushGateFor(command) {
  const result = evaluateGates('Bash', { command });
  return result && PUSH_GATES.has(result.gate) ? result.gate : null;
}

test('text that only mentions a force push does not trip the push gates', () => {
  for (const command of [
    `cat > notes.md <<EOF\n${P} is bad\nEOF`,
    `cat >> docs/x.md <<'EOF'\n${P} is bad\nEOF`,
    `echo "never run ${P}" > rules.md`,
    `printf 'avoid ${PF}\\n' >> docs/x.md`,
    `git commit -m "docs: explain why ${P} is blocked"`,
    `gh pr create --title t --body "we block ${P}"`,
  ]) {
    assert.equal(pushGateFor(command), null, `inert text was blocked: ${command}`);
  }
});

test('a real force push still blocks, alone or after harmless text', () => {
  for (const command of [
    `${P} origin main`,
    PF,
    `cd x && ${P.replace('--force', '')} origin main --force`,
    `echo ok; ${P} origin feature`,
    `echo ok && ${PF} origin feature`,
    `git commit -m x && ${P} origin feature`,
    `echo "$(${P} origin feature)"`,
  ]) {
    assert.ok(pushGateFor(command), `real force push slipped through: ${command}`);
  }
});

test('shapes that can execute the quoted or written text keep the old match', () => {
  for (const command of [
    `echo "${P}" | sh`,
    `printf '${P}\\n' | bash`,
    `echo '${P}' | xargs -I{} sh -c {}`,
    `echo '${P}' > r.sh && sh r.sh`,
    `echo \\' $(${P}) \\'`,
    `echo \\" <(${P}) \\"`,
    `cat <<EOF | bash\n${P}\nEOF`,
    `bash <<EOF\n${P}\nEOF`,
    `source /dev/stdin <<EOF\n${P}\nEOF`,
    `cat > r.sh <<EOF\n${P}\nEOF`,
    `gh alias set x '!${P}'`,
    `cat > n.md <<EOF\n$(${P})\nEOF`,
    `cat > n.md <<EOF\n\`${P}\`\nEOF`,
    `echo "x\ncat > n.md <<EOF\n" ; ${P} ; echo "\nEOF`,
    `echo hi # it's\n${P}\necho ok # don't`,
    `echo '${P}' >&run.sh; sh run.sh`,
    `echo '${P}' >& run.sh && bash run.sh`,
    `echo '${P}' > x.md; sh x.md`,
    `printf '${P}' > x.txt; . ./x.txt`,
    `./echo '${P}'`,
    `printf -v 'a[$(${P})]' 1`,
    `printf -v x '%s' '$(${P})'; echo \${x@P}`,
    `printf -v x '%s' 'a[$(${P})]'; echo $[x]`,
    `echo hi & ${PF} origin x`,
  ]) {
    assert.ok(pushGateFor(command), `executable shape was cleaned and slipped through: ${command}`);
  }
});

test('the cleaner returns the command unchanged unless it blanked something', () => {
  assert.equal(textWithoutInertForcePushMentions(`${P} origin main`), `${P} origin main`);
  assert.equal(textWithoutInertForcePushMentions(`echo "${P}" | sh`), `echo "${P}" | sh`);
  assert.doesNotMatch(textWithoutInertForcePushMentions(`echo "${P}" > a.md`), /git push/);
});
