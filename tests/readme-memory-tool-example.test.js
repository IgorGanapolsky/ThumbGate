'use strict';

// The README's copy-paste Messages API example must run as pasted. We run it against a fake
// @anthropic-ai/sdk that asks for one memory create, then answers, and check the note landed.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const REPO = path.join(__dirname, '..');

function exampleFrom(file) {
  const text = fs.readFileSync(path.join(REPO, file), 'utf8');
  const blocks = [...text.matchAll(/```js\n([\s\S]*?)```/g)].map((m) => m[1]);
  const block = blocks.find((b) => b.includes("require('thumbgate/adapters/claude-agent-sdk/memory-tool.js')") && b.includes('messages.create'));
  assert.ok(block, `${file} has the memory tool example`);
  return block;
}

const FAKE_SDK = `
class Anthropic {
  constructor() {
    let turn = 0;
    this.messages = { create: async ({ tools, messages }) => {
      if (!tools.some((t) => t.type === 'memory_20250818' && t.name === 'memory')) throw new Error('memory tool not passed');
      turn += 1;
      if (turn === 1) return { content: [{ type: 'tool_use', id: 'tu_1', name: 'memory', input: { command: 'create', path: '/memories/checklist.md', file_text: 'step 3 next\\n' } }] };
      const last = messages[messages.length - 1];
      if (!last.content[0] || last.content[0].type !== 'tool_result' || last.content[0].is_error) throw new Error('bad tool_result: ' + JSON.stringify(last));
      return { content: [{ type: 'text', text: 'Saved. Step 3 is next.' }] };
    } };
  }
}
module.exports = Anthropic;
module.exports.default = Anthropic;
`;

for (const file of ['docs/README-DETAILS.md', 'adapters/claude-agent-sdk/README.md']) {
  test(`${file} memory tool example runs as pasted`, () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-readme-mem-'));
    const sdkDir = path.join(dir, 'node_modules', '@anthropic-ai', 'sdk');
    fs.mkdirSync(sdkDir, { recursive: true });
    fs.writeFileSync(path.join(sdkDir, 'index.js'), FAKE_SDK);
    fs.writeFileSync(path.join(sdkDir, 'package.json'), '{"name":"@anthropic-ai/sdk","main":"index.js"}');
    fs.symlinkSync(REPO, path.join(dir, 'node_modules', 'thumbgate'), 'dir');
    fs.writeFileSync(path.join(dir, 'example.js'), exampleFrom(file));
    const env = { ...process.env, THUMBGATE_NO_TELEMETRY: '1' };
    const res = spawnSync(process.execPath, ['example.js'], { cwd: dir, env, encoding: 'utf8', timeout: 30_000 });
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /Step 3 is next/);
    assert.equal(fs.readFileSync(path.join(dir, 'agent-memory', 'checklist.md'), 'utf8'), 'step 3 next\n');
  });
}
