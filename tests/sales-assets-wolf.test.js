const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const files = [
  'docs/sales/WOLF-AT-THE-DOOR.md',
  'docs/sales/outreach-email-wolf.md',
  'docs/sales/social-post-wolf.md',
];
for (const f of files) {
  const text = fs.readFileSync(path.join(root, f), 'utf8');
  assert.match(text, /Version: v1\.0\.0/, `${f} carries version header`);
  assert.match(text, /wolf/i, `${f} uses wolf framing`);
  assert.doesNotMatch(text, /\$2,500|14-day pilot/i, `${f} keeps pilot price out of public copy`);
  assert.doesNotMatch(text, /guarantee|100% safe|never fails/i, `${f} makes no absolute claims`);
}
const home = fs.readFileSync(path.join(root, files[0]), 'utf8');
assert.match(home, /claude plugin install thumbgate --marketplace IgorGanapolsky\/ThumbGate/);
assert.match(home, /\$19\/mo/);
console.log('sales-assets-wolf: ok');
