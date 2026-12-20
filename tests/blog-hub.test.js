'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const read = (...parts) => fs.readFileSync(path.join(root, ...parts), 'utf8');

test('blog hub is a Poolside-style series index with CTAs', () => {
  const hub = read('public', 'blog.html');
  assert.match(hub, /Agent Firewall Engineering/i);
  assert.match(hub, /Process over outcome/i);
  assert.match(hub, /Inside your boundary/i);
  assert.match(hub, /href="\/blog\/process-over-outcome-gates"/);
  assert.match(hub, /href="\/blog\/inside-your-boundary"/);
  assert.match(hub, /href="\/blog\/a-10-dollar-vps-is-not-a-computer"/);
  assert.match(hub, /Igor Ganapolsky · 7 min read/);
assert.match(hub, /href="\/blog\/a-receipt-is-not-world-state"/);
  assert.match(hub, /Igor Ganapolsky · 11 min read/);

  assert.match(hub, /class="nav-buy" href="\/pilot">Team pilot · by request<\/a>/);
  assert.doesNotMatch(hub, /Enterprise gate · \$499/);
  assert.match(hub, /"@type": "Blog"/);
});

test('blog posts exist with honest process and boundary claims', () => {
  const processPost = read('public', 'blog', 'process-over-outcome-gates.html');
  const boundaryPost = read('public', 'blog', 'inside-your-boundary.html');

  assert.match(processPost, /Process over outcome/i);
  assert.match(processPost, /not(?:<\/strong>)?\s*retrain your model/i);
  assert.match(processPost, /Autoresearch safety/i);
  // The $499 Setup Sprint is retired; posts point teams at the pilot.
  assert.doesNotMatch(processPost, /\$499|Setup Sprint/);
  assert.match(processPost, /href="\/pilot"/);

  assert.match(boundaryPost, /inside your boundary/i);
  assert.match(boundaryPost, /Local-first checks/i);
  assert.match(boundaryPost, /14-day team pilot/i);
  assert.doesNotMatch(boundaryPost, /\$499|Setup Sprint/);
  assert.match(boundaryPost, /do not claim a full air-gapped/i);

  const computerPost = read('public', 'blog', 'a-10-dollar-vps-is-not-a-computer.html');
  assert.match(computerPost, /A \$10 VPS is not a Computer/);
  assert.match(computerPost, /Igor Ganapolsky · 7 min read/);
  assert.match(computerPost, /CHAT_COMPLETIONS_ONLY/);
  assert.match(computerPost, /POLICY_CUE_NOT_DRIVER/);
  assert.match(computerPost, /thumbgate\.app\/\?utm_source=blog/);
  assert.match(computerPost, /cursor\.com\/blog/);
  assert.match(computerPost, /Related posts/);
  assert.doesNotMatch(computerPost, /\$499/);
  assert.doesNotMatch(computerPost, /Continuity/);
  assert.doesNotMatch(computerPost, /1,800/);
const receiptPost = read('public', 'blog', 'a-receipt-is-not-world-state.html');
  assert.match(receiptPost, /A receipt is not world-state/);
  assert.match(receiptPost, /Igor Ganapolsky · 11 min read/);
  assert.match(receiptPost, /Table of Contents/);
  assert.match(receiptPost, /Related posts/);
  assert.match(receiptPost, /cursor\.com\/blog/);
  assert.match(receiptPost, /thumbgate\.ai\/guide\?utm_source=blog/);
  assert.match(receiptPost, /"@type": "FAQPage"/);
  assert.match(receiptPost, /articleSection": "research"/);
  assert.doesNotMatch(receiptPost, /\$499/);
  assert.doesNotMatch(receiptPost, /Hashnode/i);

});

test('server maps /blog/* posts like learn and guides', () => {
  const server = read('src', 'api', 'server.js');
  assert.match(server, /const BLOG_DIR = /);
  assert.match(server, /BLOG_PAGE_PATHS_BY_SLUG/);
  assert.match(server, /pathname\.startsWith\('\/blog\/'\)/);
  assert.match(server, /dir: 'blog', route: '\/blog'/);
});

test('the long-form article template follows the blog style guide', () => {
  const guide = read('docs', 'BLOG_STYLE_GUIDE.md');
  assert.match(guide, /approaches only/i);
  assert.match(guide, /What this does not do/);
  const css = read('public', 'assets', 'blog-article.css');
  assert.match(css, /--measure: 40rem/);
  assert.match(css, /\.figure-wide/);
  // Borrow approaches, not branding: no third-party web fonts or another company's type names.
  assert.doesNotMatch(css, /@import|@font-face|anthropic/i);
  const js = read('public', 'assets', 'blog-article.js');
  assert.match(js, /requestAnimationFrame/);
});

test('no-llm-in-the-gate uses the long-form template with method and limits', () => {
  const post = read('public', 'blog', 'no-llm-in-the-gate.html');
  assert.match(post, /href="\/assets\/blog-article\.css"/);
  for (const part of [/The short version/, /class="toc"/, /How we measured/, /What this does not do/, /class="footnotes/, /Related posts/, /<figcaption>/]) {
    assert.match(post, part);
  }
  assert.match(post, /"dateModified": "2026-12-01"/);
  assert.doesNotMatch(post, /<style>/);
  assert.match(post, /0 of 67/);
  assert.match(post, /27 of 27/);
  // Force-push and rm -rf on home or root are default denies; never describe them as warn-only again.
  assert.doesNotMatch(post, /Warn \+ log<\/td><td><code>rm -rf/);
});

test('process-over-outcome-gates uses the long-form template with method and limits', () => {
  const post = read('public', 'blog', 'process-over-outcome-gates.html');
  assert.match(post, /href="\/assets\/blog-article\.css"/);
  for (const part of [/The short version/, /class="toc"/, /How we measured/, /What this does not do/, /class="footnotes/, /Related posts/, /<figcaption>/]) {
    assert.match(post, part);
  }
  assert.match(post, /"dateModified": "2026-12-01"/);
  assert.doesNotMatch(post, /<style>/);
  assert.match(post, /17 ways to fake a green run/);
});

test('the git-at-agent-scale benchmark runs and measures every operation it reports', () => {
  const { run } = require(path.join(root, 'evals', 'bench', 'git-at-agent-scale.bench.js'));
  const out = run();
  assert.equal(out.trackedFiles, 2000);
  assert.equal(out.sanity.isDirty, true);
  assert.deepEqual(out.sanity.stagedFiles, ['staged.js']);
  for (const key of ['subprocess', 'cacheHit', 'cacheMiss', 'rendezvous', 'hashAnchor']) {
    assert.ok(out.results[key].medianMs >= 0, key);
    assert.ok(out.results[key].p95Ms >= out.results[key].medianMs, key);
  }
});

test('git-at-agent-scale reports reproducible timings and states where each module is used', () => {
  const post = read('public', 'blog', 'git-at-agent-scale.html');
  assert.match(post, /href="\/assets\/blog-article\.css"/);
  for (const part of [/The short version/, /class="toc"/, /How we measured/, /What this does not do/, /class="table-wrap"/, /<figcaption>/]) {
    assert.match(post, part);
  }
  assert.match(post, /bench\/git-at-agent-scale\.bench\.js/);
  assert.match(post, /not in the default check/);
  // The Aug 19 table's unreproducible speedup claims stay gone.
  assert.doesNotMatch(post, /213x|312x|149x/);
  assert.doesNotMatch(post, /<style>/);
});

test('the featured tutorial links to a canonical post with matching metadata', () => {
  const hub = read('public', 'blog.html');
  const post = read('public', 'blog', 'check-before-push.html');
  const metadata = html => JSON.parse(html.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/)[1]);
  const url = 'https://thumbgate.ai/blog/check-before-push';
  const entry = metadata(hub).blogPost.find(item => item.url === url);
  const article = metadata(post);
  assert.match(hub, /href="\/blog\/check-before-push"/);
  assert.ok(entry);
  assert.equal(entry.headline, article.headline);
  assert.equal(entry.datePublished, article.datePublished);
  assert.equal(entry.dateModified, article.dateModified);
  assert.equal(article.dateModified, '2026-12-19');
  assert.ok(post.includes('Updated <time datetime="2026-12-19">Dec 19, 2026</time>'));
  assert.ok(post.includes('property="article:modified_time" content="2026-12-19"'));
  assert.equal(article.mainEntityOfPage, url);
  assert.ok(post.includes(`rel="canonical" href="${url}"`));
  assert.match(post, /src="\/assets\/thumbgate-decision\.svg"[^>]*alt="[^"]+"/);
  assert.match(post, /href="\/guide"/);
});

test('the tutorial and quickstarts link to one runnable pair of Git checks', t => {
  const { spawnSync } = require('node:child_process');
  const { tmpdir } = require('node:os');
  const post = read('public', 'blog', 'check-before-push.html');
  const install = read('public', 'install.html');
  const demo = install.match(/<aside id="check-before-push"[\s\S]*?<\/aside>/)[0];
  for (const page of [post, read('README.md'), read('docs', 'README.md')]) {
    assert.ok(page.includes('/install#check-before-push'));
  }
  assert.ok(demo.includes('/blog/check-before-push'));
  // Replay only the JSON on stdin. Never pass a command from the article to a shell.
  const examples = [...demo.matchAll(/<pre><code>THUMBGATE_SANDBOX_EVAL=1 thumbgate gate-check &lt;&lt;'JSON'\n([\s\S]*?)\nJSON<\/code>/g)];
  assert.equal(examples.length, 2);
  assert.deepEqual(examples.map(([, input]) => JSON.parse(input).tool_input.command), ['git status', 'git push --force']);
  const home = fs.mkdtempSync(path.join(tmpdir(), 'thumbgate-tutorial-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const [status, push] = examples.map(([, input]) => {
    const result = spawnSync(process.execPath, [path.join(root, 'bin', 'cli.js'), 'gate-check'], {
      input, encoding: 'utf8', cwd: home, timeout: 15000,
      env: {
        PATH: process.env.PATH, NODE_PATH: process.env.NODE_PATH, HOME: home, USERPROFILE: home,
        THUMBGATE_SANDBOX_EVAL: '1', THUMBGATE_NO_TELEMETRY: '1', THUMBGATE_NO_UPDATE: '1', CI: 'true',
      },
    });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  });
  const files = fs.readdirSync(home, { recursive: true });
  for (const file of files) {
    assert.doesNotMatch(path.basename(file), /^(gate-stats|activation-recorded|activation-stages)\.json$/);
  }
  assert.deepEqual(status, {});
  assert.equal(push.hookSpecificOutput.permissionDecision, 'deny');
  const reason = '[GATE:force-push] Force push blocked.';
  assert.ok(push.hookSpecificOutput.permissionDecisionReason.startsWith(reason));
  assert.ok(post.includes(reason));
});
