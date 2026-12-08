'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

// Run with THUMBGATE_PROJECT_BROWSER_TEST=1 (needs the pinned Playwright browser). The dashboard is served from
// mocked routes, so no server or account data is involved.
// An npm install run outside a git checkout names its projects by folder (local_ keys). The all-projects page
// used to show no cards at all in that case.
const switcher = fs.readFileSync(path.join(__dirname, '..', 'public', 'project-switcher.js'), 'utf8');
const key = (prefix, n) => prefix + '_' + String(n).repeat(64);

function project(prefix, n, name, counts, lastActivity) {
  return { projectKey: key(prefix, n), projectName: name, counts: { feedback: 0, lessons: 0, gates: 0, blocks: 0, warns: 0, toolCalls: 0, agents: 0, ...counts }, lastActivity, empty: !Object.keys(counts).length };
}

async function render(browser, projects) {
  const page = await browser.newPage();
  await page.route('**/*', (route) => {
    const url = new URL(route.request().url());
    const json = (body) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
    if (url.pathname === '/project-switcher.js') return route.fulfill({ status: 200, contentType: 'text/javascript', body: switcher });
    if (url.pathname === '/v1/projects') return json({ projects, globalGateCount: 5, projectDir: null, projectDirIsProject: null });
    if (url.pathname === '/dash') return route.fulfill({ status: 200, contentType: 'text/html', body: '<!doctype html><html><body><nav class="app-top-nav"></nav><script src="/project-switcher.js"></script><script>window.ThumbGateProjects.refresh({});</script></body></html>' });
    return route.abort();
  });
  await page.goto('http://127.0.0.1:3456/dash?project=all', { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => document.querySelectorAll('#projectSwitcher option').length >= 1 && document.querySelector('#projectStatus')?.textContent);
  await page.waitForTimeout(200);
  return page;
}

test('all-projects page shows cards for folder-named projects when no git-remote project exists', {
  skip: process.env.THUMBGATE_PROJECT_BROWSER_TEST !== '1', timeout: 60000,
}, async (t) => {
  const { chromium } = require('playwright');
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());

  const onlyLocal = await render(browser, [
    project('local', 'a', 'runtime', { blocks: 3, toolCalls: 9 }, '2026-12-07T20:00:00Z'),
    project('local', 'b', 'api', {}, null),
  ]);
  assert.equal(await onlyLocal.locator('#projectCards a.pc').count(), 1, 'the active local project gets a card');
  assert.equal(await onlyLocal.locator('#projectCards a.pc [data-stat="blocks"] dd').innerText(), '3');
  await onlyLocal.close();

  const mixed = await render(browser, [
    project('repo', 'c', 'acme/widgets', { blocks: 1 }, '2026-12-07T20:00:00Z'),
    project('local', 'a', 'runtime', { blocks: 3 }, '2026-12-07T21:00:00Z'),
  ]);
  assert.equal(await mixed.locator('#projectCards a.pc').count(), 1, 'a real project keeps local ones out');
  assert.equal(await mixed.locator('#projectCards .pc-name').innerText(), 'acme/widgets');
  await mixed.close();

  const nothing = await render(browser, [project('local', 'a', 'runtime', {}, null)]);
  assert.match(await nothing.locator('#projectCards').innerText(), /No project activity recorded yet/);
  await nothing.close();
});
