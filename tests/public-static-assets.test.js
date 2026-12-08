const { isNoindexPath } = require('../scripts/seo-index-policy');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'thumbgate-static-test-'));
process.env.THUMBGATE_FEEDBACK_DIR = tmp;
process.env.THUMBGATE_API_KEY = 'test-api-key';
process.env._TEST_API_KEYS_PATH = path.join(tmp, 'api-keys.json');

const { startServer } = require('../src/api/server');
const root = path.join(__dirname, '..');
const publicDir = path.join(root, 'public');

let handle;
let origin = '';

test.before(async () => {
  handle = await startServer({ port: 0 });
  origin = `http://127.0.0.1:${handle.port}`;
});

test.after(async () => {
  handle.server.closeIdleConnections?.();
  handle.server.closeAllConnections?.();
  await new Promise((resolve) => handle.server.close(resolve));
});


// One table row by its label, so a verdict check never reads a later row.
function coverageRow(html, label) {
  const at = html.indexOf(label);
  assert.ok(at >= 0, `row "${label}" is on the page`);
  const start = html.lastIndexOf('<tr', at);
  const end = html.indexOf('</tr>', at);
  assert.ok(start >= 0 && end > at, `row "${label}" is inside a table row`);
  return html.slice(start, end + 5);
}

test('GET /assets/instagram-card.png serves image/png without an API key', async () => {
  const res = await fetch(`${origin}/assets/instagram-card.png`);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'image/png');
  assert.ok(Number(res.headers.get('content-length')) > 0, 'content-length must be non-zero');
  assert.match(res.headers.get('cache-control') || '', /max-age=/);
});

test('GET /thumbgate-logo.png serves the checkout-ready brand logo without an API key', async () => {
  const res = await fetch(`${origin}/thumbgate-logo.png`);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'image/png');
  assert.ok(Number(res.headers.get('content-length')) > 0);
});

test('GET /thumbgate-icon.png and brand assets serve public Stripe images', async () => {
  const [iconRes, checkoutIconRes, proIconRes, teamIconRes, checkoutLogoRes] = await Promise.all([
    fetch(`${origin}/thumbgate-icon.png`),
    fetch(`${origin}/assets/brand/thumbgate-icon-512.png`),
    fetch(`${origin}/assets/brand/thumbgate-icon-pro-512.png`),
    fetch(`${origin}/assets/brand/thumbgate-icon-team-512.png`),
    fetch(`${origin}/assets/brand/thumbgate-logo-1200x360.png`),
  ]);

  for (const res of [iconRes, checkoutIconRes, proIconRes, teamIconRes, checkoutLogoRes]) {
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'image/png');
    assert.ok(Number(res.headers.get('content-length')) > 0);
  }
});

test('GET /assets/tiktok-agent-memory.mp4 serves video/mp4 without an API key', async () => {
  const res = await fetch(`${origin}/assets/tiktok-agent-memory.mp4`);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'video/mp4');
  assert.ok(Number(res.headers.get('content-length')) > 0);
});

test('HEAD /assets/... returns headers only', async () => {
  const res = await fetch(`${origin}/assets/instagram-card.png`, { method: 'HEAD' });
  assert.equal(res.status, 200);
  const body = await res.text();
  assert.equal(body, '');
});

test('GET /assets/missing.png returns 404, not 401', async () => {
  const res = await fetch(`${origin}/assets/does-not-exist-${Date.now()}.png`);
  assert.equal(res.status, 404);
  assert.notEqual(res.status, 401, 'must not require an API key for the assets prefix');
});

test('GET /assets/../server.js is rejected (no path traversal)', async () => {
  const res = await fetch(`${origin}/assets/..%2fapi%2fserver.js`);
  assert.ok([403, 404].includes(res.status), `expected 403 or 404, got ${res.status}`);
  assert.notEqual(res.status, 200);
});

test('GET /media/thumbgate-demo.gif serves the animated demo GIF without an API key', async () => {
  const res = await fetch(`${origin}/media/thumbgate-demo.gif`);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'image/gif');
  assert.ok(Number(res.headers.get('content-length')) > 0);
});

test('GET /media/thumbgate-gate-demo.mp4 serves video/mp4 and answers Range requests (iOS Safari needs 206)', async () => {
  const full = await fetch(`${origin}/media/thumbgate-gate-demo.mp4`, { method: 'HEAD' });
  assert.equal(full.status, 200);
  assert.equal(full.headers.get('content-type'), 'video/mp4');
  assert.equal(full.headers.get('accept-ranges'), 'bytes');
  const size = Number(full.headers.get('content-length'));
  assert.ok(size > 1000);

  const part = await fetch(`${origin}/media/thumbgate-gate-demo.mp4`, { headers: { Range: 'bytes=0-99' } });
  assert.equal(part.status, 206);
  assert.equal(part.headers.get('content-range'), `bytes 0-99/${size}`);
  assert.equal((await part.arrayBuffer()).byteLength, 100);

  const tail = await fetch(`${origin}/media/thumbgate-gate-demo.mp4`, { headers: { Range: 'bytes=-10' } });
  assert.equal(tail.status, 206);
  assert.equal((await tail.arrayBuffer()).byteLength, 10);

  const bad = await fetch(`${origin}/media/thumbgate-gate-demo.mp4`, { headers: { Range: `bytes=${size + 5}-` } });
  assert.equal(bad.status, 416);
  assert.equal(bad.headers.get('content-range'), `bytes */${size}`);
});

test('GET /media/does-not-exist.gif returns 404', async () => {
  const res = await fetch(`${origin}/media/does-not-exist.gif`);
  assert.equal(res.status, 404);
});

test('GET /media/../server.js is rejected (no path traversal)', async () => {
  const res = await fetch(`${origin}/media/..%2fapi%2fserver.js`);
  assert.ok([403, 404].includes(res.status), `expected 403 or 404, got ${res.status}`);
  assert.notEqual(res.status, 200);
});


test('packaged well-known MCP server card is valid JSON', () => {
  const payload = JSON.parse(fs.readFileSync(path.join(root, '.well-known/mcp/server-card.json'), 'utf8'));
  assert.equal(payload.name, 'thumbgate');
  assert.equal(typeof payload.version, 'string');
});

test('landing page does not render empty revenue links', async () => {
  const res = await fetch(`${origin}/`);
  assert.equal(res.status, 200);
  const html = await res.text();

  assert.doesNotMatch(html, /href=""/, 'rendered landing page must not contain empty href links');
  assert.doesNotMatch(html, /__SPRINT_DIAGNOSTIC_CHECKOUT_URL__|__WORKFLOW_SPRINT_CHECKOUT_URL__/);
  assert.doesNotMatch(html, /https:\/\/buy\.stripe\.com\/28E00j3Uge1E2dzgWL3sI2J/);
  assert.doesNotMatch(html, /https:\/\/buy\.stripe\.com\/6oU00j8aw2iWdWh9uj3sI2K/);
  assert.match(html, /href="\/checkout\/pro"[^>]*data-cta-id="homepage_pro_checkout"/);
  assert.doesNotMatch(html, /\$499|Setup Sprint|diagnostic-pay/);
  assert.doesNotMatch(html, /(?:href|action)="[^"]*workflow-sprint-intake/);
});

test('landing page presents configured self-serve Pro and free installation clearly', async () => {
  const res = await fetch(`${origin}/`);
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.match(html, /Pro is about memory/);
  assert.match(html, /href="\/checkout\/pro"/);
  assert.match(html, /free local CLI/i);
  assert.doesNotMatch(html, /\$499|Setup Sprint|two business days/);
});

test('landing page explains pre-action enforcement instead of passive logging', async () => {
  const res = await fetch(`${origin}/`);
  assert.equal(res.status, 200);
  const html = await res.text();

  assert.match(html, /Capture feedback/);
  assert.match(html, /Remember locally/);
  assert.match(html, /Rank and refine/);
  assert.match(html, /Gate the next action/);
  assert.match(html, /allowed, warned, or denied/);
  assert.match(coverageRow(html, 'Sending a secret out'), /<td>Denied<\/td><td>Denied<\/td><\/tr>$/);
  assert.match(html, /Other flagged actions only warn unless you turn on strict mode/);
});

test('homepage and pricing surfaces expose canonical and LLM context links', async () => {
  const pages = [
    ['/', `${origin}/`, `${origin}/llm-context.md`],
    ['/pricing', `${origin}/pricing`, `${origin}/llm-context.md`],
    ['/pro', `${origin}/pro`, `${origin}/llm-context.md`],
    ['/partner-intake', `${origin}/partner-intake`, `${origin}/llm-context.md`],
  ];

  for (const [pathname, canonicalUrl, contextUrl] of pages) {
    const res = await fetch(`${origin}${pathname}`);
    assert.equal(res.status, 200, `${pathname} should render`);
    const html = await res.text();
    assert.match(html, new RegExp(`<link rel="canonical" href="${canonicalUrl.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"`));
    assert.match(html, new RegExp(`<link rel="alternate" type="text/markdown" title="ThumbGate LLM context" href="${contextUrl.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"`));
  }
});

test('GET /partner-intake serves a clean form-only partner handoff', async () => {
  const res = await fetch(`${origin}/partner-intake?utm_source=aiventyx&utm_medium=partner&utm_campaign=hosted_listing`);
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type') || '', /text\/html/);
  const html = await res.text();
  assert.match(html, /Partner Workflow Intake/);
  assert.match(html, /action="\/v1\/intake\/workflow-sprint"/);
  assert.match(html, /data-partner-intake-form/);
  assert.match(html, /name="ctaId" value="partner_intake_submit"/);
  assert.match(html, /name="source" value="aiventyx"/);
  assert.match(html, /name="utmSource" value="aiventyx"/);
  assert.match(html, /name="utmMedium" value="partner"/);
  assert.match(html, /name="utmCampaign" value="hosted_listing"/);
  assert.doesNotMatch(html, /\$\s*\d|Stripe|checkout|payment|data-revenue-cta/i);
});

test('GET /diagnostic forwards to the Agent Risk Diagnostic; /sprint returns an explicit retirement response', async () => {
  const fwd = await fetch(`${origin}/diagnostic`, { redirect: 'manual' });
  assert.equal(fwd.status, 301);
  assert.equal(fwd.headers.get('location'), '/agent-risk-diagnostic');
  const res = await fetch(`${origin}/sprint`, { redirect: 'manual' });
  assert.equal(res.status, 410);
  assert.match(res.headers.get('content-type') || '', /application\/json/);
  assert.equal(res.headers.get('cache-control'), 'no-store');
  assert.equal(res.headers.get('link'), '</pricing>; rel="alternate"');
  assert.equal(res.headers.get('location'), null);
  assert.deepEqual(await res.json(), { error: 'This offer has been retired.', pricingUrl: '/pricing' });
});

test('workflow diagnostic aliases preserve the retirement response', async () => {
  const paths = [
    '/workflow-diagnostic',
    '/workflow-diagnostic.html',
    '/sprint',
    '/sprint.html',
    '/workflow-hardening',
    '/workflow-hardening.html',
    '/workflow-hardening-sprint',
    '/workflow-hardening-sprint.html',
    '/workflow-sprint',
    '/workflow-sprint.html',
  ];

  for (const pathname of paths) {
    const res = await fetch(`${origin}${pathname}`, { redirect: 'manual' });
    assert.equal(res.status, 410, `${pathname} should be retired`);
    assert.match(res.headers.get('content-type') || '', /application\/json/);
    assert.equal(res.headers.get('location'), null);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    assert.equal((await res.json()).pricingUrl, '/pricing');
  }
});

test('GET /install serves the verified distribution and buyer path page', async () => {
  const paths = ['/install', '/install.html', '/marketplace', '/marketplaces'];

  for (const pathname of paths) {
    const res = await fetch(`${origin}${pathname}`, { redirect: 'manual' });
    assert.equal(res.status, 200, `${pathname} should render install page`);
    assert.match(res.headers.get('content-type') || '', /text\/html/);
    const html = await res.text();
    assert.match(html, /Registry versions checked/);
    assert.match(html, /npm package/);
    assert.match(html, /VS Code Marketplace/);
    assert.match(html, /Open VSX/);
    assert.match(html, /MCP Registry/);
    assert.doesNotMatch(html, /Cursor public Marketplace|Marketplace Plugin Not Found/, 'no distribution-workflow notes on the install page');
    assert.match(html, /id="grok"/);
    assert.match(html, /id="hermes"/);
    assert.match(html, /grok mcp add thumbgate/);
    assert.match(html, /hermes-gate/);
    assert.match(html, /\/pilot\?utm_source=install_page/);
    assert.doesNotMatch(html, /href="\/diagnostic/, "no links to the retired /diagnostic page");
    assert.match(html, /14-day team pilot/);
    assert.doesNotMatch(html, /\$499|Setup Sprint/);
  }
});

test('GET /sitemap.xml lists current pricing and excludes retired service pages', async () => {
  const res = await fetch(`${origin}/sitemap.xml`);
  assert.equal(res.status, 200);
  const xml = await res.text();
  assert.doesNotMatch(xml, /<loc>[^<]*\/(?:diagnostic|workflow-hardening-sprint)<\/loc>/);
  for (const route of ['/pricing']) {
    assert.match(xml, new RegExp(`<loc>[^<]*${route}<\\/loc>`), `sitemap must list ${route}`);
    const entry = xml.match(new RegExp(`<url>\\s*<loc>[^<]*${route}<\\/loc>[\\s\\S]*?<\\/url>`));
    assert.ok(entry, `${route} <url> block must exist`);
    assert.match(entry[0], /<priority>0\.9<\/priority>/);
  }
});

test('GET /sitemap.xml includes the install page at priority 0.9', async () => {
  const res = await fetch(`${origin}/sitemap.xml`);
  assert.equal(res.status, 200);
  const xml = await res.text();
  assert.match(xml, /<loc>[^<]*\/install<\/loc>/);
  const entry = xml.match(/<url>\s*<loc>[^<]*\/install<\/loc>[\s\S]*?<\/url>/);
  assert.ok(entry, '/install <url> block must exist');
  assert.match(entry[0], /<priority>0\.9<\/priority>/);
});

test('LLM discovery file is available at root and well-known paths with canonical thumbgate.ai URLs', async () => {
  const [rootRes, wellKnownRes] = await Promise.all([
    fetch(`${origin}/llms.txt`),
    fetch(`${origin}/.well-known/llms.txt`),
  ]);

  for (const res of [rootRes, wellKnownRes]) {
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type') || '', /text\/plain/);
    const body = await res.text();
    assert.match(body, /^# ThumbGate/m);
    assert.match(body, /https:\/\/thumbgate\.ai\/llm-context\.md/);
    assert.match(body, /https:\/\/thumbgate\.ai\/pricing/);
    assert.doesNotMatch(body, /thumbgate-production\.up\.railway\.app/);
    assert.doesNotMatch(body, /\/public\/llm-context\.md/);
  }
});

test('agent setup prompt is served as markdown and listed in the sitemap', async () => {
  const res = await fetch(`${origin}/setup-prompt.md`);
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type') || '', /text\/markdown/);
  const body = await res.text();
  assert.match(body, /^# You are setting up ThumbGate/m);
  assert.match(body, /npx thumbgate init/);
  assert.match(body, /npx thumbgate doctor/);
  const xml = await (await fetch(`${origin}/sitemap.xml`)).text();
  assert.match(xml, /\/setup-prompt\.md<\/loc>/);
});

test('Agentic.ai domain verification file is publicly accessible without auth', async () => {
  const res = await fetch(`${origin}/.well-known/agentic-verify.txt`);
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type') || '', /text\/plain/);
  assert.equal(
    (await res.text()).trim(),
    '3588d0ad8f7b89fd7b9fbf771c1dd7dd09310e88aa6a7ae049b1decfa971650b',
  );
});

test('landing page internal links resolve without auth or broken .html aliases', async () => {
  const res = await fetch(`${origin}/`);
  assert.equal(res.status, 200);
  const html = await res.text();
  const hrefs = Array.from(html.matchAll(/<a\b[^>]*href="([^"]*)"/gi), (match) => match[1])
    .filter((href) => href && href.startsWith('/'))
    .map((href) => href.split('#')[0])
    .filter(Boolean);
  const uniquePaths = Array.from(new Set(hrefs));
  const failures = [];

  for (const pathname of uniquePaths) {
    const target = `${origin}${pathname}`;
    const linkRes = await fetch(target, {
      method: 'HEAD',
      redirect: 'manual',
      headers: {
        'user-agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15',
        accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      },
    });
    if (![200, 204, 301, 302, 303, 307, 308].includes(linkRes.status)) {
      failures.push(`${pathname} -> ${linkRes.status}`);
    }
  }

  assert.deepEqual(failures, []);
});

test('public marketing .html aliases remain live for existing indexed links', async () => {
  const paths = [
    '/guide.html',
    '/chatgpt-app.html',
    '/chatgpt-plugin.html',
    '/codex-plugin.html',
    '/compare.html',
    '/learn.html',
    '/guides/claude-desktop.html',
    '/guides/claude-code-prevent-repeated-mistakes.html',
    '/guides/cursor-prevent-repeated-mistakes.html',
    '/compare/mem0.html',
    '/learn/agent-harness-pattern.html',
  ];

  for (const pathname of paths) {
    const res = await fetch(`${origin}${pathname}`, { method: 'HEAD' });
    assert.equal(res.status, 200, `${pathname} should resolve`);
    assert.match(res.headers.get('content-type') || '', /text\/html/);
  }
});

test('GET /chatgpt-app serves the ChatGPT app and GPT Action landing HTML', async () => {
  const [routeRes, htmlRes, legacyAliasRes] = await Promise.all([
    fetch(`${origin}/chatgpt-app`),
    fetch(`${origin}/chatgpt-app.html`),
    fetch(`${origin}/chatgpt-plugin`),
  ]);

  for (const res of [routeRes, htmlRes, legacyAliasRes]) {
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type') || '', /text\/html/);
    const body = await res.text();
    assert.match(body, /ThumbGate for ChatGPT/);
    assert.match(body, /GPT Action schema/);
    assert.match(body, /Open ThumbGate GPT/);
    assert.match(body, /native thumbs rating buttons are not the ThumbGate memory path/i);
    assert.match(body, /npx thumbgate init --agent codex/);
    assert.match(body, /does not claim official OpenAI marketplace approval/i);
  }
});

test('HEAD /chatgpt-app responds 200 with html content-type and no body', async () => {
  const res = await fetch(`${origin}/chatgpt-app`, { method: 'HEAD' });
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type') || '', /text\/html/);
  assert.equal(await res.text(), '');
});

test('public marketing directory aliases redirect to canonical pages', async () => {
  const cases = [
    ['/lessons/', '/lessons'],
    ['/guides', '/learn'],
    ['/guides/', '/learn'],
    ['/guides.html', '/learn'],
    ['/services', '/pricing'],
    ['/services.html', '/pricing'],
  ];

  for (const [pathname, expectedLocation] of cases) {
    const res = await fetch(`${origin}${pathname}`, {
      method: 'HEAD',
      redirect: 'manual',
    });
    assert.equal(res.status, 302, `${pathname} should redirect`);
    assert.equal(res.headers.get('location'), expectedLocation);
  }
});

test('public sales copy avoids unsupported pricing, traction, and guarantee claims', async () => {
  const files = [
    'index.html',
    'pro.html',
    'blog.html',
    'guides/claude-code-prevent-repeated-mistakes.html',
    'guides/cursor-prevent-repeated-mistakes.html',
  ];
  const bannedClaims = [
    /money-back guarantee/i,
    /\b(?:money-back|revenue|income|results?) guarantee\b/i,
    /fastest-growing repo/i,
    /100K GitHub stars/i,
    /~?1,700 developers install/i,
    /Zero of them ever saw a checkout button/i,
    /100% of npm users/i,
    /income guarantees?/i,
    /revenue guarantees?/i,
  ];

  for (const file of files) {
    const html = fs.readFileSync(path.join(publicDir, file), 'utf-8');
    for (const claimPattern of bannedClaims) {
      assert.doesNotMatch(html, claimPattern, `${file} contains unsupported claim ${claimPattern}`);
    }
  }
});

test('/checkout/pro requires explicit email-backed intent before Stripe', async () => {
  const res = await fetch(`${origin}/checkout/pro`, { redirect: 'manual' });
  assert.equal(res.status, 200, 'expected intent confirmation page');
  const html = await res.text();
  assert.match(html, /action="\/go\/pro-direct" method="POST"/);
  assert.match(html, /data-i="pro_checkout_direct_stripe"/);
  assert.doesNotMatch(html, /<form action="https:\/\/buy\.stripe\.com\//);
});

test('GET /codex-enterprise serves the Dell partnership landing HTML', async () => {
  const [routeRes, htmlRes] = await Promise.all([
    fetch(`${origin}/codex-enterprise`),
    fetch(`${origin}/codex-enterprise.html`),
  ]);
  for (const res of [routeRes, htmlRes]) {
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type') || '', /text\/html/);
    const body = await res.text();
    assert.ok(body.length > 500, 'codex-enterprise page must render non-empty HTML');
  }
});

test('HEAD /codex-enterprise responds 200 with html content-type (no body)', async () => {
  const res = await fetch(`${origin}/codex-enterprise`, { method: 'HEAD' });
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type') || '', /text\/html/);
});

test('GET /sitemap.xml leaves out the pruned /codex-enterprise', async () => {
  const res = await fetch(`${origin}/sitemap.xml`);
  assert.equal(res.status, 200);
  const xml = await res.text();
  assert.doesNotMatch(xml, /<loc>[^<]*\/codex-enterprise<\/loc>/, 'pruned from search in config/seo-index-policy.json');
  // The new entry uses priority 0.85 — guards against accidental priority drift.
  const entry = xml.match(/<url>\s*<loc>[^<]*\/codex-enterprise<\/loc>[\s\S]*?<\/url>/);
  assert.equal(entry, null, 'pruned from search in config/seo-index-policy.json');
});

test('GET /sitemap.xml includes /chatgpt-app at priority 0.85', async () => {
  const res = await fetch(`${origin}/sitemap.xml`);
  assert.equal(res.status, 200);
  const xml = await res.text();
  assert.match(xml, /<loc>[^<]*\/chatgpt-app<\/loc>/, 'sitemap must list /chatgpt-app');
  const entry = xml.match(/<url>\s*<loc>[^<]*\/chatgpt-app<\/loc>[\s\S]*?<\/url>/);
  assert.ok(entry, 'chatgpt-app <url> block must exist');
  assert.match(entry[0], /<priority>0\.85<\/priority>/);
});

test('the AI FinOps learn page is served, kept out of the sitemap, and claims no budget enforcement', async () => {
  const sitemap = await (await fetch(`${origin}/sitemap.xml`)).text();
  assert.doesNotMatch(sitemap, /<loc>[^<]*\/learn\/ai-finops-agent-spend-guardrails<\/loc>/, 'pruned from search in config/seo-index-policy.json');
  const res = await fetch(`${origin}/learn/ai-finops-agent-spend-guardrails`);
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.doesNotMatch(html, /budget enforcement/i, 'ThumbGate caps no tokens or dollars, so the page must not claim budget enforcement');
  assert.match(html, /does not cap tokens or dollars/i, 'the page says plainly what the gates do not do');
});

test('the review-then-post learn page is served, kept out of the sitemap, and names only the shipped send gate', async () => {
  const sitemap = await (await fetch(`${origin}/sitemap.xml`)).text();
  assert.doesNotMatch(sitemap, /<loc>[^<]*\/learn\/review-then-post-agent-outbound-gate<\/loc>/, 'pruned from search in config/seo-index-policy.json');
  const res = await fetch(`${origin}/learn/review-then-post-agent-outbound-gate`);
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.match(html, /outbound-[a-z]+-send/, 'names the shipped default gate');
  assert.match(html, /tests\/gates-engine-outbound-[a-z]+\.test\.js/, 'links the tests behind the claim');
  assert.match(html, /It does not judge what a message says/, 'says plainly what ThumbGate does not do');
  assert.match(html, /not affiliated with or endorsed by HeyCatch/);
});

test('the Claude Ship rules learn page is served, kept out of the sitemap, and describes only shipped gates', async () => {
  const sitemap = await (await fetch(`${origin}/sitemap.xml`)).text();
  assert.doesNotMatch(sitemap, /<loc>[^<]*\/learn\/claude-ship-agent-pr-rules<\/loc>/, 'pruned from search in config/seo-index-policy.json');
  const res = await fetch(`${origin}/learn/claude-ship-agent-pr-rules`);
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.match(html, /scripts\/three-strikes-gate\.js/, 'points at the shipped three-strikes gate');
  assert.match(html, /THUMBGATE_PR_DISCIPLINE=1/, 'says how to turn the gates on');
  assert.match(html, /It does not review code or approve PRs/, 'says plainly what ThumbGate does not do');
  assert.match(html, /not affiliated with or endorsed by Anthropic/);
});

test('the Claude desktop apps learn page is served, kept out of the sitemap, and says the app does not enforce', async () => {
  const sitemap = await (await fetch(`${origin}/sitemap.xml`)).text();
  assert.doesNotMatch(sitemap, /<loc>[^<]*\/learn\/claude-artifact-desktop-apps<\/loc>/, 'pruned from search in config/seo-index-policy.json');
  const res = await fetch(`${origin}/learn/claude-artifact-desktop-apps`);
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.match(html, /support\.claude\.com\/en\/articles\/18516354/, 'cites Anthropic\'s own install guide');
  assert.match(html, /It does not enforce anything/, 'the companion app must not be presented as the enforcement point');
  assert.match(html, /npx thumbgate desktop-snapshot --json/);
  assert.match(html, /not affiliated with or endorsed by Anthropic/);
});

test('the autonomous-attacker learn page is served, in the sitemap, cites Perplexity and says the checks warn by default', async () => {
  const sitemap = await (await fetch(`${origin}/sitemap.xml`)).text();
  assert.match(sitemap, /<loc>[^<]*\/learn\/autonomous-ai-attacker-agent-guardrails<\/loc>/);
  const res = await fetch(`${origin}/learn/autonomous-ai-attacker-agent-guardrails`);
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.match(html, /perplexity\.ai\/hub\/blog\/how-perplexity-defended-against-an-autonomous-ai-attacker/);
  assert.match(html, /Both checks warn by default/);
  assert.match(html, /THUMBGATE_HARD_BLOCK_GATES=cloud-metadata-ssrf,probe-storm/);
  assert.match(html, /not affiliated with or endorsed by Perplexity/);
});

test('the Mellum reasoning-mode learn page is served, kept out of the sitemap, cites sources, and names the real env var', async () => {
  const sitemap = await (await fetch(`${origin}/sitemap.xml`)).text();
  assert.doesNotMatch(sitemap, /<loc>[^<]*\/learn\/mellum-instruct-no-thinking-routing<\/loc>/, 'pruned from search in config/seo-index-policy.json');
  const res = await fetch(`${origin}/learn/mellum-instruct-no-thinking-routing`);
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.match(html, /thenewstack\.io\/jetbrains-mellum2-1-instruct-coding-model/);
  assert.match(html, /huggingface\.co\/JetBrains\/Mellum2\.1-12B-A2\.5B-Instruct/);
  assert.match(html, /THUMBGATE_LOCAL_MODEL_FAMILY=mellum/);
  assert.match(html, /not affiliated with or endorsed by JetBrains/);
});

test('the streamed lesson retrieval learn page is served, kept out of the sitemap, cites sources, and names the real env var', async () => {
  const sitemap = await (await fetch(`${origin}/sitemap.xml`)).text();
  assert.doesNotMatch(sitemap, /<loc>[^<]*\/learn\/long-context-streamed-lesson-retrieval<\/loc>/, 'pruned from search in config/seo-index-policy.json');
  const res = await fetch(`${origin}/learn/long-context-streamed-lesson-retrieval`);
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.match(html, /infoq\.com\/news\/2026\/11\/google-long-context-training/);
  assert.match(html, /THUMBGATE_RETRIEVAL_SCAN=auto/);
  assert.match(html, /It is off by default/);
  assert.match(html, /not affiliated with or endorsed by Google/);
});

test('the Siren sandbox-escape learn page is served, kept out of the sitemap, cites the primary source, and names only real gates', async () => {
  const sitemap = await (await fetch(`${origin}/sitemap.xml`)).text();
  assert.doesNotMatch(sitemap, /<loc>[^<]*\/learn\/siren-agent-sandbox-escape-gates<\/loc>/, 'pruned from search in config/seo-index-policy.json');
  const res = await fetch(`${origin}/learn/siren-agent-sandbox-escape-gates`);
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.match(html, /safeguards\.anthropic\.com\/2026\/siren\//, 'every figure must trace to Anthropic\'s own post');
  assert.match(html, /does not fix the sandbox/i, 'the page says what the gates do not do');
  assert.match(html, /not affiliated with Anthropic/i);
  const gateIds = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'config', 'gates', 'default.json'), 'utf8')).gates.map((g) => g.id);
  const named = html.match(/sandbox-[a-z-]+(?=<\/code>)/g) || [];
  assert.equal(new Set(named).size, 5, 'the page names the five sandbox gates');
  for (const id of named) assert.ok(gateIds.includes(id), `page names ${id}, which must be a real default gate`);
});

test('the trigger-audit learn page is served, kept out of the sitemap, cites arXiv 2611.26450, and names a real CLI command', async () => {
  const sitemap = await (await fetch(`${origin}/sitemap.xml`)).text();
  assert.doesNotMatch(sitemap, /<loc>[^<]*\/learn\/trigger-audit-learned-rules<\/loc>/, 'pruned from search in config/seo-index-policy.json');
  const res = await fetch(`${origin}/learn/trigger-audit-learned-rules`);
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.match(html, /arxiv\.org\/abs\/2611\.26450/, 'every figure must trace to the paper');
  assert.match(html, /does not edit model weights/i, 'the page says ThumbGate is not doing what the paper does');
  assert.match(html, /not affiliated with the paper/i);
  for (const figure of ['99.17%', '100.00%', '42.2%', '61.7%', '11,134', '12,800']) assert.ok(html.includes(figure), `page cites ${figure}`);
  const { findCommand } = require('../scripts/cli-schema');
  assert.ok(findCommand('gate-audit'), 'gate-audit must be a real CLI command');
});

test('the Shirudo learn page is served, kept out of the sitemap, cites OpenAI, and claims only shipped protection', async () => {
  const sitemap = await (await fetch(`${origin}/sitemap.xml`)).text();
  assert.doesNotMatch(sitemap, /<loc>[^<]*\/learn\/openai-shirudo-shields-for-agent-actions<\/loc>/, 'pruned from search in config/seo-index-policy.json');
  const res = await fetch(`${origin}/learn/openai-shirudo-shields-for-agent-actions`);
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.match(html, /openai\.com\/index\/introducing-shirudo\//, 'every Shirudo statement must trace to the OpenAI post');
  assert.match(html, /not affiliated with OpenAI or Cisco/i);
  assert.match(html, /What this does not do/);
  assert.match(html, /is not shipped/, 'the tamper-evident record is labelled as not shipped');
  const gateIds = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'config', 'gates', 'default.json'), 'utf8')).gates.map((g) => g.id);
  assert.ok(gateIds.includes('self-protect-config'), 'the page names a real default gate');
});

test('the post-quantum receipts learn page is served, kept out of the sitemap, cites Fortinet and NIST, and names real commands', async () => {
  const sitemap = await (await fetch(`${origin}/sitemap.xml`)).text();
  assert.doesNotMatch(sitemap, /<loc>[^<]*\/learn\/post-quantum-signed-agent-receipts<\/loc>/, 'pruned from search in config/seo-index-policy.json');
  const res = await fetch(`${origin}/learn/post-quantum-signed-agent-receipts`);
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.match(html, /video\.fortinet\.com\/watch\/fortios-8-0-1-post-quantum/, 'FortiOS statements trace to Fortinet');
  assert.match(html, /csrc\.nist\.gov\/pubs\/fips\/204/);
  assert.match(html, /not affiliated with Fortinet/i);
  assert.match(html, /What this does not do/);
  assert.match(html, /Node 24\.6/, 'states the Node requirement');
  const receipts = require('../scripts/action-receipts');
  assert.deepEqual(receipts.ML_DSA_ALGS, ['ml-dsa-44', 'ml-dsa-65', 'ml-dsa-87'], 'the parameter sets the page names are the ones the code accepts');
  assert.equal(typeof receipts.generateMlDsaKey, 'function');
});

test('the SubQ Savant learn page is served, kept out of the sitemap, cites SubQ docs, and names a real command', async () => {
  const sitemap = await (await fetch(`${origin}/sitemap.xml`)).text();
  assert.doesNotMatch(sitemap, /<loc>[^<]*\/learn\/gate-long-context-agents-subq-savant<\/loc>/, 'pruned from search in config/seo-index-policy.json');
  const res = await fetch(`${origin}/learn/gate-long-context-agents-subq-savant`);
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.match(html, /docs\.subq\.ai\/using-the-api\/models\//, 'SubQ model and price statements trace to SubQ docs');
  assert.match(html, /not affiliated with or endorsed by Subquadratic/i);
  assert.match(html, /What this does not do/);
  assert.match(html, /SubQ's own figures; we did not reproduce them/, 'vendor benchmarks are labelled as vendor claims');
  const audit = require('../scripts/long-context-rule-audit');
  assert.equal(audit.SUBQ_BASE_URL, 'https://api.subq.ai/v1', 'the endpoint the page names is the one the code calls');
  assert.equal(typeof audit.runRuleAudit, 'function');
});

test('the Claude Code auto mode learn page is served, in the sitemap, cites Anthropic, and matches the code', async () => {
  const sitemap = await (await fetch(`${origin}/sitemap.xml`)).text();
  assert.match(sitemap, /<loc>[^<]*\/learn\/claude-code-auto-mode-default<\/loc>/);
  const res = await fetch(`${origin}/learn/claude-code-auto-mode-default`);
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.match(html, /claude\.com\/resources\/articles\/auto-mode-default-in-claude-code/, 'auto mode statements trace to Anthropic');
  assert.match(html, /not affiliated with or endorsed by Anthropic/i);
  assert.match(html, /The numbers are Anthropic's own; we did not reproduce them/);
  assert.match(html, /What this does not do/);
  const auto = require('../scripts/thumbs-up-auto-approve');
  assert.equal(auto.isArbitraryCodeRunner('npx some-tool'), true, 'the page says npx is left to the classifier');
  assert.equal(typeof require('../scripts/auto-mode-doctor').autoModeReport, 'function');
});

test('the Goldfish lesson-check learn page is served, in the sitemap, cites Google, and names commands that exist', async () => {
  const sitemap = await (await fetch(`${origin}/sitemap.xml`)).text();
  assert.match(sitemap, /<loc>[^<]*\/learn\/goldfish-check-agent-lessons<\/loc>/);
  const res = await fetch(`${origin}/learn/goldfish-check-agent-lessons`);
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.match(html, /opensource\.googleblog\.com\/2026\/10\/introducing-elephant-goldfish-model-plugin\.html/);
  assert.match(html, /not affiliated with or endorsed by Google/i);
  assert.match(html, /What this does not do/);
  const schema = require('../scripts/cli-schema');
  const names = (schema.CLI_COMMANDS || []).map((c) => c.name);
  for (const cmd of ['lesson-goldfish', 'lesson-consolidate']) {
    if (html.includes(`thumbgate ${cmd}`)) assert.ok(names.includes(cmd) || fs.readFileSync(path.join(__dirname, '..', 'bin', 'cli.js'), 'utf8').includes(`case '${cmd}'`), `${cmd} is a real command`);
  }
  const { checkLesson } = require('../scripts/lesson-goldfish');
  assert.equal(typeof checkLesson, 'function');
});

test('the raw-log learn page is served, in the sitemap, cites Hatchery, and its commands are real', async () => {
  const sitemap = await (await fetch(`${origin}/sitemap.xml`)).text();
  assert.match(sitemap, /<loc>[^<]*\/learn\/raw-logs-agent-memory<\/loc>/);
  const res = await fetch(`${origin}/learn/raw-logs-agent-memory`);
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.match(html, /hatchery\.build\/blog\/the-bitter-lesson-for-agent-memory/);
  assert.match(html, /What this does not do/);
  assert.match(html, /not affiliated with or endorsed by Hatchery/);
  const cli = fs.readFileSync(path.join(__dirname, '..', 'bin', 'cli.js'), 'utf8');
  assert.ok(cli.includes("case 'log':") && cli.includes("case 'wiki':"), 'thumbgate log and thumbgate wiki are real commands');
  assert.equal(typeof require('../scripts/raw-log').query, 'function');
});

test('the lesson dose learn page is served, in the sitemap, cites the paper, and names a real env var', async () => {
  const sitemap = await (await fetch(`${origin}/sitemap.xml`)).text();
  assert.match(sitemap, /<loc>[^<]*\/learn\/lesson-dose-in-context-examples<\/loc>/);
  const res = await fetch(`${origin}/learn/lesson-dose-in-context-examples`);
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.match(html, /arxiv\.org\/abs\/2611\.40122/);
  assert.match(html, /What this does not do/);
  assert.match(html, /THUMBGATE_LESSON_DOSE/);
  const promptLessons = require('../scripts/prompt-lessons');
  assert.deepEqual(promptLessons.doseArms({ THUMBGATE_LESSON_DOSE: 'on' }), [1, 2, 3]);
});

test('GET /agents-cost-savings serves the FinOps-for-AI landing HTML', async () => {
  const [routeRes, htmlRes] = await Promise.all([
    fetch(`${origin}/agents-cost-savings`),
    fetch(`${origin}/agents-cost-savings.html`),
  ]);
  for (const res of [routeRes, htmlRes]) {
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type') || '', /text\/html/);
    const body = await res.text();
    assert.ok(body.length > 500, 'agents-cost-savings page must render non-empty HTML');
    // Lock in the prevention-vs-reporting framing and the CLI cross-link —
    // those are the page's reason for existing, not generic agent-cost copy.
    assert.match(body, /prevention/i);
    assert.match(body, /thumbgate cost/i);
  }
});

test('HEAD /agents-cost-savings responds 200 with html content-type', async () => {
  const res = await fetch(`${origin}/agents-cost-savings`, { method: 'HEAD' });
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type') || '', /text\/html/);
});

test('GET /sitemap.xml leaves out the pruned /agents-cost-savings', async () => {
  const res = await fetch(`${origin}/sitemap.xml`);
  assert.equal(res.status, 200);
  const xml = await res.text();
  const entry = xml.match(/<url>\s*<loc>[^<]*\/agents-cost-savings<\/loc>[\s\S]*?<\/url>/);
  assert.equal(entry, null, 'pruned from search in config/seo-index-policy.json');
});

test('GET /ai-malpractice-prevention serves the legal-vertical landing HTML', async () => {
  const [routeRes, htmlRes] = await Promise.all([
    fetch(`${origin}/ai-malpractice-prevention`),
    fetch(`${origin}/ai-malpractice-prevention.html`),
  ]);
  for (const res of [routeRes, htmlRes]) {
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type') || '', /text\/html/);
    const body = await res.text();
    assert.ok(body.length > 500, 'ai-malpractice-prevention page must render non-empty HTML');
    // Lock in the legal-specific framing — these are the buyer-vocabulary
    // anchors that distinguish this page from generic AI-safety positioning.
    assert.match(body, /unauthorized practice of law|UPL/i);
    assert.match(body, /privilege/i);
    assert.match(body, /conflict/i);
    assert.match(body, /ABA Formal Op/i);
    assert.match(body, /Pre-execution controls for legal AI agents/i);
    assert.match(body, /Book a 25-minute pilot walkthrough/i);
    assert.match(body, /preloaded ground truth/i);
    assert.match(body, /Local-first enforcement option/i);
    assert.match(body, /No guaranteed-malpractice-prevention claim/i);
  }
});

test('HEAD /ai-malpractice-prevention responds 200 with html content-type', async () => {
  const res = await fetch(`${origin}/ai-malpractice-prevention`, { method: 'HEAD' });
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type') || '', /text\/html/);
});

test('GET /sitemap.xml leaves out the pruned /ai-malpractice-prevention', async () => {
  const res = await fetch(`${origin}/sitemap.xml`);
  assert.equal(res.status, 200);
  const xml = await res.text();
  const entry = xml.match(/<url>\s*<loc>[^<]*\/ai-malpractice-prevention<\/loc>[\s\S]*?<\/url>/);
  // Pruned 2026-12-01: the buyer is the individual developer, not legal teams (config/seo-index-policy.json).
  assert.equal(entry, null, 'pruned from search in config/seo-index-policy.json');
});

test('GET /sitemap.xml leaves out the pruned background-agent control layer', async () => {
  const res = await fetch(`${origin}/sitemap.xml`);
  assert.equal(res.status, 200);
  const xml = await res.text();
  const entry = xml.match(/<url>\s*<loc>[^<]*\/learn\/background-agent-control-layer<\/loc>[\s\S]*?<\/url>/);
  assert.equal(entry, null, 'pruned from search in config/seo-index-policy.json');
});

test('GET /sitemap.xml leaves out the pruned enterprise and deterministic workflow learning pages', async () => {
  const res = await fetch(`${origin}/sitemap.xml`);
  assert.equal(res.status, 200);
  const xml = await res.text();
  for (const slug of [
    'agentic-enterprise-context-brain',
    'deterministic-agent-workflows',
  ]) {
    const entry = xml.match(new RegExp(`<url>\\s*<loc>[^<]*/learn/${slug}</loc>[\\s\\S]*?</url>`));
    assert.equal(entry, null, 'pruned from search in config/seo-index-policy.json');
  }
});

test('GET /compare/claude-code-hooks serves the hand-written comparison page', async () => {
  const res = await fetch(`${origin}/compare/claude-code-hooks`);
  assert.equal(res.status, 200);
  assert.match(String(res.headers.get('content-type')), /text\/html/);
  const html = await res.text();
  // Title + canonical positioning
  assert.match(html, /ThumbGate vs claude-code-hooks/);
  assert.match(html, /Hosted Sync vs Local Shell Scripts/);
  // FAQ schema + structured data must be present for LLM citation
  assert.match(html, /"@type":\s*"FAQPage"/);
  assert.match(html, /"@type":\s*"TechArticle"/);
  // Honest framing — must link to karanb192's repo
  assert.match(html, /github\.com\/karanb192\/claude-code-hooks/);
  // Comparison table must surface the key differentiation rows
  assert.match(html, /Agents supported/);
  assert.match(html, /Cross-machine sync/);
  assert.match(html, /Adapter maintenance/);
});

test('GET /sitemap.xml includes the claude-code-hooks comparison page', async () => {
  const res = await fetch(`${origin}/sitemap.xml`);
  assert.equal(res.status, 200);
  const xml = await res.text();
  const entry = xml.match(/<url>\s*<loc>[^<]*\/compare\/claude-code-hooks<\/loc>[\s\S]*?<\/url>/);
  assert.ok(entry, 'compare/claude-code-hooks <url> block must exist');
  assert.match(entry[0], /<priority>0\.85<\/priority>/);
});

test('GET /compare/bumblebee serves the hand-written comparison page', async () => {
  const res = await fetch(`${origin}/compare/bumblebee`);
  assert.equal(res.status, 200);
  assert.match(String(res.headers.get('content-type')), /text\/html/);
  const html = await res.text();
  // Title + canonical positioning
  assert.match(html, /ThumbGate vs Bumblebee/);
  assert.match(html, /Runtime Enforcement Pairs With Static Inventory/);
  // FAQ + TechArticle schema must be present for LLM citation
  assert.match(html, /"@type":\s*"FAQPage"/);
  assert.match(html, /"@type":\s*"TechArticle"/);
  // Honest framing — must link to Perplexity's repo
  assert.match(html, /github\.com\/perplexityai\/bumblebee/);
  // Comparison table must surface the key rows
  assert.match(html, /What it does/);
  assert.match(html, /What it blocks/);
  assert.match(html, /Output format/);
});

test('GET /sitemap.xml leaves out the pruned bumblebee comparison page', async () => {
  const res = await fetch(`${origin}/sitemap.xml`);
  assert.equal(res.status, 200);
  const xml = await res.text();
  const entry = xml.match(/<url>\s*<loc>[^<]*\/compare\/bumblebee<\/loc>[\s\S]*?<\/url>/);
  assert.equal(entry, null, 'pruned from search in config/seo-index-policy.json');
});

test('GET /compare/anthropic-containment serves the hand-written comparison page', async () => {
  const res = await fetch(`${origin}/compare/anthropic-containment`);
  assert.equal(res.status, 200);
  assert.match(String(res.headers.get('content-type')), /text\/html/);
  const html = await res.text();
  // Title + positioning
  assert.match(html, /ThumbGate vs Anthropic's Claude Containment/);
  assert.match(html, /IDE-Agent Extension/);
  // FAQ + TechArticle schema for LLM citation
  assert.match(html, /"@type":\s*"FAQPage"/);
  assert.match(html, /"@type":\s*"TechArticle"/);
  // Honest framing — must cite Anthropic's actual article URL
  assert.match(html, /anthropic\.com\/engineering\/how-we-contain-claude/);
  // The three lessons that anchor the page
  assert.match(html, /Tool output is an attack surface/);
  assert.match(html, /software you build yourself is often the weakest/);
});

test('GET /sitemap.xml leaves out the pruned anthropic-containment comparison page', async () => {
  const res = await fetch(`${origin}/sitemap.xml`);
  assert.equal(res.status, 200);
  const xml = await res.text();
  const entry = xml.match(/<url>\s*<loc>[^<]*\/compare\/anthropic-containment<\/loc>[\s\S]*?<\/url>/);
  assert.equal(entry, null, 'pruned from search in config/seo-index-policy.json');
});

test('comparison pages cross-link so crawlers can discover the full set', async () => {
  // Discovery surface: every recent /compare page should link to the other recent ones,
  // so a crawler that lands on any single page can reach the others without sitemap.
  const [bb, cch] = await Promise.all([
    fetch(`${origin}/compare/bumblebee`).then((r) => r.text()),
    fetch(`${origin}/compare/claude-code-hooks`).then((r) => r.text()),
  ]);
  // /compare/bumblebee must link to anthropic-containment
  assert.match(bb, /href="\/compare\/anthropic-containment"/);
  // /compare/claude-code-hooks must link to both newer pages
  assert.match(cch, /href="\/compare\/anthropic-containment"/);
  assert.match(cch, /href="\/compare\/bumblebee"/);
});

test('GET /compare/oak-and-sparrow-gatekeeper serves the hand-written comparison page', async () => {
  const res = await fetch(`${origin}/compare/oak-and-sparrow-gatekeeper`);
  assert.equal(res.status, 200);
  assert.match(String(res.headers.get('content-type')), /text\/html/);
  const html = await res.text();
  // Title + positioning
  assert.match(html, /ThumbGate vs Gatekeeper/);
  assert.match(html, /Agent-Action Gate Pairs With Workforce-Input Gate/);
  // FAQ + TechArticle schema for LLM citation
  assert.match(html, /"@type":\s*"FAQPage"/);
  assert.match(html, /"@type":\s*"TechArticle"/);
  // Honest framing — must link to Oak & Sparrow's actual site
  assert.match(html, /oakandsparrowsystemsenterprise\.io/);
  // The shared-architecture frame that anchors the page
  assert.match(html, /deterministic enforcement/);
});

test('GET /sitemap.xml leaves out the pruned oak-and-sparrow-gatekeeper comparison page', async () => {
  const res = await fetch(`${origin}/sitemap.xml`);
  assert.equal(res.status, 200);
  const xml = await res.text();
  const entry = xml.match(/<url>\s*<loc>[^<]*\/compare\/oak-and-sparrow-gatekeeper<\/loc>[\s\S]*?<\/url>/);
  assert.equal(entry, null, 'pruned from search in config/seo-index-policy.json');
});

test('comparison pages link back to oak-and-sparrow-gatekeeper for discovery', async () => {
  // Every recently-shipped /compare page must back-link to the newest one so a crawler
  // landing on bumblebee / claude-code-hooks / anthropic-containment can reach it.
  const [bb, cch, ant] = await Promise.all([
    fetch(`${origin}/compare/bumblebee`).then((r) => r.text()),
    fetch(`${origin}/compare/claude-code-hooks`).then((r) => r.text()),
    fetch(`${origin}/compare/anthropic-containment`).then((r) => r.text()),
  ]);
  assert.match(bb, /href="\/compare\/oak-and-sparrow-gatekeeper"/);
  assert.match(cch, /href="\/compare\/oak-and-sparrow-gatekeeper"/);
  assert.match(ant, /href="\/compare\/oak-and-sparrow-gatekeeper"/);
});

test('GET /learn/ac-dc-runtime-enforcement serves the hand-written learn page', async () => {
  const res = await fetch(`${origin}/learn/ac-dc-runtime-enforcement`);
  assert.equal(res.status, 200);
  assert.match(String(res.headers.get('content-type')), /text\/html/);
  const html = await res.text();
  // Title + positioning
  assert.match(html, /AC\/DC governs the code agents write/);
  assert.match(html, /Runtime enforcement governs what agents do/);
  // FAQ + TechArticle schema for LLM citation
  assert.match(html, /"@type":\s*"FAQPage"/);
  assert.match(html, /"@type":\s*"TechArticle"/);
  // Honest framing — must cite Sonar's article + The New Stack
  assert.match(html, /sonarsource\.com\/blog\/the-future-is-ac-dc/);
  assert.match(html, /thenewstack\.io\/agentic-development-cycle-framework/);
  // The structural-gap claim that anchors the page
  assert.match(html, /Pre-Execution Gate/);
  assert.match(html, /PreToolUse/);
});

test('GET /sitemap.xml leaves out the pruned /learn/ac-dc-runtime-enforcement', async () => {
  const res = await fetch(`${origin}/sitemap.xml`);
  assert.equal(res.status, 200);
  const xml = await res.text();
  const entry = xml.match(/<url>\s*<loc>[^<]*\/learn\/ac-dc-runtime-enforcement<\/loc>[\s\S]*?<\/url>/);
  assert.equal(entry, null, 'pruned from search in config/seo-index-policy.json');
});

test('background-agent-control-layer links to ac-dc-runtime-enforcement for discovery', async () => {
  // Discovery surface: the most-trafficked /learn page should reach the newest one.
  const html = await fetch(`${origin}/learn/background-agent-control-layer`).then((r) => r.text());
  assert.match(html, /href="\/learn\/ac-dc-runtime-enforcement"/);
});

test('GET /compare/arcjet serves the hand-written comparison page', async () => {
  const res = await fetch(`${origin}/compare/arcjet`);
  assert.equal(res.status, 200);
  assert.match(String(res.headers.get('content-type')), /text\/html/);
  const html = await res.text();
  // Title + positioning
  assert.match(html, /ThumbGate vs Arcjet/);
  assert.match(html, /Agent-Outbound Gate Pairs With App-Inbound Firewall/);
  // FAQ + TechArticle schema for LLM citation
  assert.match(html, /"@type":\s*"FAQPage"/);
  assert.match(html, /"@type":\s*"TechArticle"/);
  // Honest framing — must link to Arcjet's actual docs + the TNS Arcjet article we cite
  assert.match(html, /docs\.arcjet\.com/);
  assert.match(html, /thenewstack\.io\/arcjet-wafs-guards-ai-agents-security/);
  // The dual-side framing that anchors the page
  assert.match(html, /inbound/);
  assert.match(html, /outbound/);
});

test('GET /sitemap.xml leaves out the pruned arcjet comparison page', async () => {
  const res = await fetch(`${origin}/sitemap.xml`);
  assert.equal(res.status, 200);
  const xml = await res.text();
  const entry = xml.match(/<url>\s*<loc>[^<]*\/compare\/arcjet<\/loc>[\s\S]*?<\/url>/);
  assert.equal(entry, null, 'pruned from search in config/seo-index-policy.json');
});

test('comparison pages link back to arcjet for discovery', async () => {
  // Every recently-shipped /compare page must back-link to the newest one so a crawler
  // landing on any one of them can reach the arcjet page.
  const [bb, cch, ant, gk] = await Promise.all([
    fetch(`${origin}/compare/bumblebee`).then((r) => r.text()),
    fetch(`${origin}/compare/claude-code-hooks`).then((r) => r.text()),
    fetch(`${origin}/compare/anthropic-containment`).then((r) => r.text()),
    fetch(`${origin}/compare/oak-and-sparrow-gatekeeper`).then((r) => r.text()),
  ]);
  assert.match(bb, /href="\/compare\/arcjet"/);
  assert.match(cch, /href="\/compare\/arcjet"/);
  assert.match(ant, /href="\/compare\/arcjet"/);
  assert.match(gk, /href="\/compare\/arcjet"/);
});

test('GET /ai-malpractice-prevention surfaces the monitor-vs-enforce framing', async () => {
  const res = await fetch(`${origin}/ai-malpractice-prevention`);
  assert.equal(res.status, 200);
  const html = await res.text();
  // The pre-fold callout the demo opens with — pre-empts the "monitoring" frame
  // that's currently dominant in TNS / agent-observability coverage.
  assert.match(html, /Monitor vs enforce/);
  assert.match(html, /runtime block before execution/);
});

test('GET /learn/feedback-loop-vs-decision-layer serves the hand-written learn page', async () => {
  const res = await fetch(`${origin}/learn/feedback-loop-vs-decision-layer`);
  assert.equal(res.status, 200);
  assert.match(String(res.headers.get('content-type')), /text\/html/);
  const html = await res.text();
  assert.match(html, /feedback loop is the product/);
  assert.match(html, /PreToolUse hook is its endpoint/);
  assert.match(html, /"@type":\s*"FAQPage"/);
  assert.match(html, /"@type":\s*"TechArticle"/);
  assert.match(html, /Stage 1 &mdash; Capture/);
  assert.match(html, /Stage 2 &mdash; Memory/);
  assert.match(html, /Stage 3 &mdash; Rule promotion/);
  assert.match(html, /Stage 4 &mdash; Enforcement/);
});

test('GET /sitemap.xml includes /learn/feedback-loop-vs-decision-layer at priority 0.9', async () => {
  const res = await fetch(`${origin}/sitemap.xml`);
  assert.equal(res.status, 200);
  const xml = await res.text();
  const entry = xml.match(/<url>\s*<loc>[^<]*\/learn\/feedback-loop-vs-decision-layer<\/loc>[\s\S]*?<\/url>/);
  assert.ok(entry, 'feedback-loop-vs-decision-layer <url> block must exist');
  assert.match(entry[0], /<priority>0\.9<\/priority>/);
});

test('GET /guides/hermes-agent-guardrails serves the Hermes positioning guide and keeps it out of the sitemap', async () => {
  const [guideRes, sitemapRes] = await Promise.all([
    fetch(`${origin}/guides/hermes-agent-guardrails`),
    fetch(`${origin}/sitemap.xml`),
  ]);

  assert.equal(guideRes.status, 200);
  assert.match(String(guideRes.headers.get('content-type')), /text\/html/);
  const html = await guideRes.text();
  assert.match(html, /Hermes Agent Guardrails/);
  assert.match(html, /ThumbGate keeps the growing agent safe/);
  assert.match(html, /persistent memory, generated skills, messaging gateways, scheduled automations, and sandboxed execution/);
  assert.match(html, /Go Pro|Start intake|Pay \$499 diagnostic/);

  assert.equal(sitemapRes.status, 200);
  const sitemap = await sitemapRes.text();
  assert.doesNotMatch(sitemap, /<loc>[^<]*\/guides\/hermes-agent-guardrails<\/loc>/, 'pruned from search in config/seo-index-policy.json');
});

test('GET /guides/agent-context-governance serves context governance guide and keeps it out of the sitemap', async () => {
  const [guideRes, sitemapRes] = await Promise.all([
    fetch(`${origin}/guides/agent-context-governance`),
    fetch(`${origin}/sitemap.xml`),
  ]);

  assert.equal(guideRes.status, 200);
  assert.match(String(guideRes.headers.get('content-type')), /text\/html/);
  const html = await guideRes.text();
  assert.match(html, /Agent Context Governance/);
  assert.match(html, /More Context Is Not Governance/);
  assert.match(html, /MCP config integrity gate/);
  assert.match(html, /Customer-response draft gate/);
  assert.match(html, /Tool lockdown gate/);
  assert.match(html, /AI-authored code gate/);
  assert.match(html, /Go Pro|Start intake|Pay \$499 diagnostic/);

  assert.equal(sitemapRes.status, 200);
  const sitemap = await sitemapRes.text();
  assert.doesNotMatch(sitemap, /<loc>[^<]*\/guides\/agent-context-governance<\/loc>/, 'pruned from search in config/seo-index-policy.json');
});

test('background-agent-control-layer links to feedback-loop-vs-decision-layer for discovery', async () => {
  const html = await fetch(`${origin}/learn/background-agent-control-layer`).then((r) => r.text());
  assert.match(html, /href="\/learn\/feedback-loop-vs-decision-layer"/);
});

test('GET /compare/anthropic-claude-for-legal serves the hand-written comparison page', async () => {
  const res = await fetch(`${origin}/compare/anthropic-claude-for-legal`);
  assert.equal(res.status, 200);
  assert.match(String(res.headers.get('content-type')), /text\/html/);
  const html = await res.text();
  // Title + positioning
  assert.match(html, /ThumbGate vs Claude for Legal/);
  assert.match(html, /Runtime Gate Pairs With Anthropic's Practice-Area Plugins/);
  // FAQ + TechArticle schema for LLM citation
  assert.match(html, /"@type":\s*"FAQPage"/);
  assert.match(html, /"@type":\s*"TechArticle"/);
  // Honest framing — must cite Anthropic launch sources
  assert.match(html, /artificiallawyer\.com\/2026\/05\/12\/claude-for-legal-launches/);
  // The full feedback-loop framing — NOT PreToolUse-only
  assert.match(html, /full ThumbGate loop/);
  assert.match(html, /Rule promotion/);
});

test('GET /sitemap.xml leaves out the pruned anthropic-claude-for-legal comparison page', async () => {
  const res = await fetch(`${origin}/sitemap.xml`);
  assert.equal(res.status, 200);
  const xml = await res.text();
  const entry = xml.match(/<url>\s*<loc>[^<]*\/compare\/anthropic-claude-for-legal<\/loc>[\s\S]*?<\/url>/);
  assert.equal(entry, null, 'pruned from search in config/seo-index-policy.json');
});

test('comparison pages link back to anthropic-claude-for-legal for discovery', async () => {
  const [bb, cch, ant, gk, arc] = await Promise.all([
    fetch(`${origin}/compare/bumblebee`).then((r) => r.text()),
    fetch(`${origin}/compare/claude-code-hooks`).then((r) => r.text()),
    fetch(`${origin}/compare/anthropic-containment`).then((r) => r.text()),
    fetch(`${origin}/compare/oak-and-sparrow-gatekeeper`).then((r) => r.text()),
    fetch(`${origin}/compare/arcjet`).then((r) => r.text()),
  ]);
  assert.match(bb, /href="\/compare\/anthropic-claude-for-legal"/);
  assert.match(cch, /href="\/compare\/anthropic-claude-for-legal"/);
  assert.match(ant, /href="\/compare\/anthropic-claude-for-legal"/);
  assert.match(gk, /href="\/compare\/anthropic-claude-for-legal"/);
  assert.match(arc, /href="\/compare\/anthropic-claude-for-legal"/);
});

test('/ai-malpractice-prevention surfaces feedback-loop framing + jump-link to live demos in the hero', async () => {
  const res = await fetch(`${origin}/ai-malpractice-prevention`);
  assert.equal(res.status, 200);
  const html = await res.text();
  // The feedback-loop callout (CEO scope correction surfaced in the hero)
  assert.match(html, /The gate learns from your attorneys/);
  assert.match(html, /href="\/learn\/feedback-loop-vs-decision-layer"/);
  // The jump-link to the live gate demos (so Igor doesn't have to scroll through 9 sections mid-demo)
  assert.match(html, /href="#live-gate-demos"[^>]*>Try the live gates/);
});

test('/ai-malpractice-prevention surfaces the GT-aligned predictability bridge', async () => {
  const res = await fetch(`${origin}/ai-malpractice-prevention`);
  assert.equal(res.status, 200);
  const html = await res.text();
  // The bridge paragraph that translates our defensive frame into GT's own three nouns
  // (predictability, insights, value) — the same language GT's public innovation page uses.
  assert.match(html, /Predictability you can put in front of a client/);
  assert.match(html, /Predictability\. Insights\. Value\./);
  assert.match(html, /agentic-AI deployment.*predictable enough to sell/i);
});

test('GET /favicon.ico serves the directory-verification favicon without an API key', async () => {
  const res = await fetch(`${origin}/favicon.ico`);
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type') || '', /icon/);
  assert.ok(Number(res.headers.get('content-length')) > 0, 'favicon must be non-zero');
});

test('GET /docs/connectors serves the MCP connector documentation (PRM resource_documentation target)', async () => {
  const res = await fetch(`${origin}/docs/connectors`);
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type') || '', /text\/html/);
  const body = await res.text();
  assert.match(body, /Remote MCP Connector/, 'must render the connector doc title');
  assert.match(body, /\/mcp/, 'must show the connect URL');
  assert.match(body, /reviewer credential/i, 'must document the read-only reviewer credential');
  assert.match(body, /PKCE/i, 'must describe the OAuth 2.1 PKCE flow');
});

test('GET /docs/connectors/ (trailing slash) also resolves', async () => {
  const res = await fetch(`${origin}/docs/connectors/`);
  assert.equal(res.status, 200);
});

// Regression guard: every hand-written comparison page must appear in the sitemap.
// Root cause this prevents: compare pages were enumerated in a hand-maintained list,
// so new public/compare/*.html files silently fell out of /sitemap.xml and became
// undiscoverable by crawlers and AI answer engines (Google AI Overviews/AI Mode,
// ChatGPT, Perplexity) on their buyer-intent queries. renderSitemapXml now derives
// these from the filesystem; this test pins that contract so it can't drift again.
test('GET /sitemap.xml lists every public/compare/*.html page', async () => {
  const comparePages = fs
    .readdirSync(path.join(publicDir, 'compare'))
    .filter((file) => file.endsWith('.html'))
    .map((file) => `/compare/${file.replace(/\.html$/, '')}`);

  assert.ok(comparePages.length >= 13, `expected the full compare catalog, got ${comparePages.length}`);

  const res = await fetch(`${origin}/sitemap.xml`);
  assert.equal(res.status, 200);
  const xml = await res.text();

  const missing = comparePages.filter((p) => !isNoindexPath(p)).filter(
    (p) => !new RegExp(`<loc>[^<]*${p.replace(/[/-]/g, (c) => `\\${c}`)}</loc>`).test(xml),
  );
  assert.deepEqual(missing, [], `comparison pages missing from sitemap: ${missing.join(', ')}`);
});

// Regression guard: guide pages are AI-search/GEO landing pages, so adding one
// without a sitemap entry makes it effectively invisible to crawlers.
test('GET /sitemap.xml lists every public/guides/*.html page', async () => {
  const guidePages = fs
    .readdirSync(path.join(publicDir, 'guides'))
    .filter((file) => file.endsWith('.html'))
    .map((file) => `/guides/${file.replace(/\.html$/, '')}`);

  assert.ok(guidePages.includes('/guides/vllm-serving-guardrails'), 'expected vLLM guide to be part of the guide catalog');

  const res = await fetch(`${origin}/sitemap.xml`);
  assert.equal(res.status, 200);
  const xml = await res.text();

  const missing = guidePages.filter((p) => !isNoindexPath(p)).filter(
    (p) => !new RegExp(`<loc>[^<]*${p.replace(/[/-]/g, (c) => `\\${c}`)}</loc>`).test(xml),
  );
  assert.deepEqual(missing, [], `guide pages missing from sitemap: ${missing.join(', ')}`);
});

// Root cause this prevents: the /compare hub linked to a hand-maintained subset of the
// catalog (4 of 13 pages), so flagship buyer-intent comparisons (claude-code-hooks, arcjet,
// bumblebee, anthropic-containment, ...) were live and in the sitemap but unreachable from
// the hub whose entire job is to list them — and the homepage strip had the same drift.
// This test pins the contract: the hub must link to every public/compare/*.html page.
test('GET /compare hub links to every public/compare/*.html page', async () => {
  const comparePages = fs
    .readdirSync(path.join(publicDir, 'compare'))
    .filter((file) => file.endsWith('.html'))
    .map((file) => `/compare/${file.replace(/\.html$/, '')}`);

  assert.ok(comparePages.length >= 13, `expected the full compare catalog, got ${comparePages.length}`);

  const res = await fetch(`${origin}/compare`);
  assert.equal(res.status, 200);
  const html = await res.text();

  const missing = comparePages.filter((p) => !isNoindexPath(p)).filter(
    (p) => !new RegExp(`href="${p.replace(/[/-]/g, (c) => `\\${c}`)}"`).test(html),
  );
  assert.deepEqual(missing, [], `comparison pages missing from the /compare hub: ${missing.join(', ')}`);
});

// GEO: comparison and high-intent landing pages carry FAQPage structured data so they
// are eligible to be pulled into AI Overviews / AI Mode on their category queries.
test('comparison and key landing pages expose FAQPage structured data', async () => {
  for (const pagePath of ['/compare/rein', '/agent-manager', '/yt']) {
    const res = await fetch(`${origin}${pagePath}`);
    assert.equal(res.status, 200, `${pagePath} must serve`);
    const body = await res.text();
    assert.match(body, /"@type":\s*"FAQPage"/, `${pagePath} must declare FAQPage schema`);
    assert.match(body, /"@type":\s*"Question"/, `${pagePath} must include at least one Question`);
  }
});

test('GET /compare/cloudflare-writeguard serves the hand-written comparison page', async () => {
  const res = await fetch(`${origin}/compare/cloudflare-writeguard`);
  assert.equal(res.status, 200);
  assert.match(String(res.headers.get('content-type')), /text\/html/);
  const html = await res.text();
  assert.match(html, /ThumbGate vs Cloudflare WriteGuard/);
  assert.match(html, /Tool-Call Gate vs MCP Portal Gate/);
  assert.match(html, /contained write/);
  assert.match(html, /"@type":\s*"FAQPage"/);
  assert.match(html, /infoq\.com\/news\/2026\/08\/cloudflare-writeguard-mcp-safety/);
  assert.match(html, /href="\/compare\/oak-and-sparrow-gatekeeper"/);
});

test('GET /sitemap.xml leaves out the pruned cloudflare-writeguard comparison page', async () => {
  const res = await fetch(`${origin}/sitemap.xml`);
  assert.equal(res.status, 200);
  const xml = await res.text();
  const entry = xml.match(/<url>\s*<loc>[^<]*\/compare\/cloudflare-writeguard<\/loc>[\s\S]*?<\/url>/);
  assert.equal(entry, null, 'pruned from search in config/seo-index-policy.json');
});

test('every URL in /sitemap.xml resolves locally (no 404s handed to crawlers)', async () => {
  const xml = await (await fetch(`${origin}/sitemap.xml`)).text();
  const paths = [...xml.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => new URL(m[1]).pathname);
  assert.ok(paths.length > 50, `expected a populated sitemap, got ${paths.length} entries`);
  const broken = [];
  for (const p of paths) {
    const res = await fetch(`${origin}${p}`, { method: 'HEAD', redirect: 'manual' });
    if (res.status === 404 || res.status >= 500) broken.push(`${res.status} ${p}`);
  }
  assert.deepEqual(broken, [], `sitemap lists pages that do not resolve:\n${broken.join('\n')}`);
});

test('GET /connectors serves the connectors page linked from /pricing', async () => {
  const res = await fetch(`${origin}/connectors`);
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type') || '', /text\/html/);
  const html = await res.text();
  assert.match(html, /<link rel="canonical" href="https:\/\/thumbgate\.ai\/connectors">/);
});
