'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const { loadStoreRoutes, routeForTags } = require('../scripts/feedback-paths');

function tmp(prefix) {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

test('store routes: env config, first match wins, bad routes ignored', () => {
  const a = tmp('tg-route-a-');
  const b = tmp('tg-route-b-');
  const env = {
    HOME: tmp('tg-home-'),
    THUMBGATE_STORE_ROUTES: JSON.stringify({
      routes: [
        { tags: ['x'], projectDir: 'relative/dir' },
        { tags: ['x'], projectDir: path.join(a, 'missing') },
        { tags: ['personal', 'owner-rules'], projectDir: a },
        { tags: ['owner-rules'], projectDir: b },
      ],
    }),
  };
  assert.equal(loadStoreRoutes({ env }).length, 2);
  assert.equal(routeForTags(['owner-rules'], { env }), a);
  assert.equal(routeForTags(['other', 'personal'], { env }), a);
  assert.equal(routeForTags(['x'], { env }), null);
  assert.equal(routeForTags([], { env }), null);
  assert.equal(routeForTags(undefined, { env }), null);
});

test('store routes: file config under HOME, broken JSON means no routes', () => {
  const home = tmp('tg-home-');
  const dir = tmp('tg-route-');
  fs.mkdirSync(path.join(home, '.thumbgate'), { recursive: true });
  const file = path.join(home, '.thumbgate', 'store-routes.json');
  fs.writeFileSync(file, JSON.stringify({ routes: [{ tags: ['personal'], projectDir: dir }] }));
  assert.equal(routeForTags(['personal'], { env: { HOME: home } }), dir);
  fs.writeFileSync(file, '{not json');
  assert.deepEqual(loadStoreRoutes({ env: { HOME: home } }), []);
});

test('MCP capture_feedback and search_lessons meet in the routed store, not the last hooked repo', async () => {
  const home = tmp('tg-home-');
  const hooked = tmp('tg-hooked-repo-');
  const personal = tmp('tg-personal-');
  execFileSync('git', ['init', '-q'], { cwd: hooked });
  fs.mkdirSync(path.join(hooked, '.thumbgate'));
  fs.mkdirSync(path.join(personal, '.thumbgate'));
  // A hook just ran in another repo: without a route, capture would follow it.
  fs.mkdirSync(path.join(home, '.thumbgate', 'runtime'), { recursive: true });
  fs.writeFileSync(path.join(home, '.thumbgate', 'runtime', 'active-project.json'), JSON.stringify({
    projectDir: hooked, projectName: 'hooked', updatedAt: new Date().toISOString(),
  }));

  const saved = { ...process.env };
  Object.assign(process.env, {
    HOME: home,
    THUMBGATE_STORE_ROUTES: JSON.stringify({ routes: [{ tags: ['personal-rules'], projectDir: personal }] }),
  });
  for (const key of ['THUMBGATE_FEEDBACK_DIR', 'THUMBGATE_PROJECT_DIR', 'CLAUDE_PROJECT_DIR', 'RAILWAY_VOLUME_MOUNT_PATH']) delete process.env[key];
  try {
    const { __test__ } = require('../adapters/mcp/server-stdio');
    await __test__.callToolInner('capture_feedback', {
      signal: 'down',
      context: 'Agent opened the wrong browser for a sign-in page.',
      whatWentWrong: 'Used the default browser instead of the one the owner named.',
      whatToChange: 'Open every sign-in page in the browser the owner named.',
      tags: ['personal-rules', 'browser-choice'],
    });
    const read = (dir) => {
      const file = path.join(dir, '.thumbgate', 'feedback-log.jsonl');
      return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
    };
    assert.match(read(personal), /wrong browser/);
    assert.doesNotMatch(read(hooked), /wrong browser/);

    if (__test__.loadPrivateMcpModule('lessonSearch')) {
      const result = await __test__.callToolInner('search_lessons', { tags: ['personal-rules'], limit: 5 });
      const payload = JSON.parse(result.content[0].text);
      assert.equal(payload.feedbackDir, path.join(personal, '.thumbgate'));
      assert.ok(payload.results.some((r) => /wrong browser|default browser/.test(JSON.stringify(r))));
    }
  } finally {
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
  }
});

test('MCP capture_feedback: an ownerCorrections route counts a relayed human correction as the owner\'s; other routes do not', async () => {
  const home = tmp('tg-home-owner-');
  const owner = tmp('tg-owner-');
  const plain = tmp('tg-plain-');
  for (const dir of [owner, plain]) fs.mkdirSync(path.join(dir, '.thumbgate'));
  const saved = { ...process.env };
  Object.assign(process.env, {
    HOME: home,
    THUMBGATE_STORE_ROUTES: JSON.stringify({ routes: [
      { tags: ['owner-rules'], projectDir: owner, ownerCorrections: true },
      { tags: ['plain-rules'], projectDir: plain },
    ] }),
  });
  for (const key of ['THUMBGATE_FEEDBACK_DIR', 'THUMBGATE_PROJECT_DIR', 'CLAUDE_PROJECT_DIR', 'RAILWAY_VOLUME_MOUNT_PATH']) delete process.env[key];
  const lastEntry = (dir) => {
    const lines = fs.readFileSync(path.join(dir, '.thumbgate', 'feedback-log.jsonl'), 'utf8').trim().split('\n');
    return JSON.parse(lines[lines.length - 1]);
  };
  // A different sighting each time: an agent repeating the person's thumb word for word is one thumb, not two.
  let sighting = 0;
  const capture = (tags, reviewOrigin) => __test__.callToolInner('capture_feedback', {
    signal: 'down',
    context: `Agent signed in with an account the owner said not to use (sighting ${(sighting += 1)}).`,
    whatWentWrong: 'Used the wrong account for a sign-in.',
    whatToChange: 'Check the account is the owner\'s personal one before signing in.',
    tags, ...(reviewOrigin ? { reviewOrigin } : {}),
  });
  let __test__;
  try {
    ({ __test__ } = require('../adapters/mcp/server-stdio'));
    await capture(['owner-rules'], 'human');
    const relayed = lastEntry(owner);
    assert.equal(relayed.reviewOrigin, 'human');
    assert.ok(relayed.tags.includes('owner-relayed'));

    await capture(['owner-rules']);
    assert.equal(lastEntry(owner).reviewOrigin, 'automated', 'no human claim, no owner thumb');

    await capture(['plain-rules'], 'human');
    assert.equal(lastEntry(plain).reviewOrigin, 'agent_relayed', 'a route without ownerCorrections never vouches as human');
  } finally {
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
  }
});
