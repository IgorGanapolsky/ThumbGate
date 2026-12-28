const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const dashboardPath = path.join(__dirname, '..', 'public', 'dashboard.html');

function readDashboard() {
  return fs.readFileSync(dashboardPath, 'utf8');
}

function readDashboardScript() {
  const dashboard = readDashboard();
  const lowerDashboard = dashboard.toLowerCase();
  const startTagIndex = lowerDashboard.indexOf('<script');
  assert.notEqual(startTagIndex, -1, 'dashboard must contain an inline script');
  const scriptBodyStart = dashboard.indexOf('>', startTagIndex);
  assert.notEqual(scriptBodyStart, -1, 'dashboard inline script must have an opening tag terminator');
  const endTagIndex = lowerDashboard.indexOf('</script', scriptBodyStart + 1);
  assert.notEqual(endTagIndex, -1, 'dashboard inline script must have a closing tag');
  return dashboard.slice(scriptBodyStart + 1, endTagIndex);
}

test('dashboard escapes tag attributes and uses data-tag buttons instead of inline handlers', () => {
  const dashboard = readDashboard();

  assert.match(dashboard, /function escAttr\(s\)/);
  assert.match(dashboard, /class="tag" data-tag="/);
  assert.match(dashboard, /title="' \+ escAttr\('Search for ' \+ t\) \+ '"/);
  assert.match(dashboard, /decodeURIComponent\(tagButton\.dataset\.tag \|\| ''\)/);
  assert.doesNotMatch(dashboard, /onclick="searchByTag\(/);
});

test('dashboard routes exception text through escaped message rendering', () => {
  const dashboard = readDashboard();

  assert.match(dashboard, /function setMessageState\(container, className, message\)/);
  assert.match(dashboard, /setMessageState\(container, 'empty', e && e\.message \? e\.message : 'Search failed'\)/);
  assert.match(dashboard, /setMessageState\(container, 'empty', 'Error: ' \+ \(e && e\.message \? e\.message : 'Unable to load feedback'\)\)/);
  assert.match(dashboard, /setMessageState\(document\.getElementById\('gatesList'\), 'empty', e && e\.message \? e\.message : 'Failed to load gates'\)/);
  assert.doesNotMatch(dashboard, /<div class="empty">' \+ e\.message \+ '<\/div>'/);
});

test('dashboard includes team metrics and gate-template tabs powered by dashboard API data', () => {
  const dashboard = readDashboard();

  assert.match(dashboard, /switchTab\('team'\)/);
  assert.match(dashboard, /switchTab\('generated'\)/);
  assert.match(dashboard, /switchTab\('settings'\)/);
  assert.match(dashboard, /switchTab\('templates'\)/);
  assert.match(dashboard, /id="teamSummaryCards"/);
  assert.match(dashboard, /id="teamRiskAgents"/);
  assert.match(dashboard, /id="teamBlockedGates"/);
  assert.match(dashboard, /id="generatedViewToolbar"/);
  assert.match(dashboard, /id="generatedViewCanvas"/);
  assert.match(dashboard, /id="settingsSummaryCards"/);
  assert.match(dashboard, /id="settingsOrigins"/);
  assert.match(dashboard, /id="templateLibrary"/);
  assert.match(dashboard, /id="predictiveSummaryCards"/);
  assert.match(dashboard, /id="predictiveAnomalies"/);
  assert.match(dashboard, /id="inventorySummaryCards"/);
  assert.match(dashboard, /id="inventoryObservedTools"/);
  assert.match(dashboard, /id="inventoryPolicySources"/);
  assert.match(dashboard, /id="backgroundAgentSummaryCards"/);
  assert.match(dashboard, /id="backgroundAgentHighlights"/);
  assert.match(dashboard, /id="backgroundAgentRunTypes"/);
  assert.match(dashboard, /id="regulatedProofSummaryCards"/);
  assert.match(dashboard, /id="regulatedProofDetails"/);
  assert.match(dashboard, /id="regulatedProofArtifacts"/);
  assert.match(dashboard, /id="actionableRemediations"/);
  assert.match(dashboard, /function renderTeam\(team, analytics\)/);
  assert.match(dashboard, /function renderPredictive\(predictive\)/);
  assert.match(dashboard, /function renderAgentInventory\(inventory\)/);
  assert.match(dashboard, /function renderBackgroundAgents\(backgroundAgents\)/);
  assert.match(dashboard, /function renderRegulatedProof\(regulatedProof\)/);
  assert.match(dashboard, /function renderGeneratedView\(spec\)/);
  assert.match(dashboard, /function loadGeneratedView\(viewName\)/);
  assert.match(dashboard, /function renderSettingsStatus\(settingsStatus\)/);
  assert.match(dashboard, /function renderTemplates\(templateLibrary\)/);
  assert.match(dashboard, /function renderActionableRemediations\(remediations\)/);
  assert.match(dashboard, /\/v1\/dashboard\/render-spec\?view=/);
  assert.match(dashboard, /Approved component catalog:/);
  assert.match(dashboard, /Forecast revenue/);
  assert.match(dashboard, /highest-ROI guardrails/i);
  assert.match(dashboard, /Agent Surface Inventory/);
  assert.match(dashboard, /Background Agent Mode/);
  assert.match(dashboard, /Regulated Buyer Proof/);
  assert.match(dashboard, /Highest-ROI Next Actions/);
});

test('dashboard includes incremental review checkpoint controls', () => {
  const dashboard = readDashboard();

  assert.match(dashboard, /id="reviewDeltaPanel"/);
  assert.match(dashboard, /id="reviewCheckpointBtn"/);
  assert.match(dashboard, /id="reviewDeltaHeadline"/);
  assert.match(dashboard, /id="reviewDeltaCheckpoint"/);
  assert.match(dashboard, /id="reviewDeltaLatest"/);
  assert.match(dashboard, /function renderReviewDelta\(reviewDelta\)/);
  assert.match(dashboard, /function markReviewed\(\)/);
  assert.match(dashboard, /projectFetch\('\/v1\/dashboard\/review-state'/);
  assert.match(dashboard, /Mark Current Dashboard Reviewed/);
});

test('dashboard defaults to the Total Feedback card highlight on first render', () => {
  const dashboard = readDashboard();

  assert.match(dashboard, /\.stat-card\.selected\s*\{/);
  assert.match(dashboard, /data-card-action="all"/);
  assert.match(dashboard, /function setSelectedCard\(action\)/);
  assert.match(dashboard, /card\.classList\.toggle\('selected', card\.dataset\.cardAction === action\)/);
  assert.match(dashboard, /<body data-revenue-assist="off">/);
  assert.match(dashboard, /function disconnectKey\(\)\s*\{\s*pauseDashboardHydration\(\);\s*dashboardDataPromise = null;/);
  assert.match(
    dashboard,
    /renderStats\(data\);\s+setSelectedCard\('all'\);[\s\S]*?scheduleDashboardHydration\(10000\);/,
    'first render should select Total Feedback before deferring dashboard hydration',
  );
  assert.match(dashboard, /document\.getElementById\('statGates'\)\.textContent = '14';\s+setSelectedCard\('all'\);/);
});

test('dashboard paints Active Gates from feedback/stats so the hero card is never stuck on —', () => {
  // Match against full HTML (dashboard may have multiple <script> tags; the
  // first is not always the main app script).
  const dashboard = readDashboard();

  // Connect path only calls /v1/feedback/stats → renderStats first. That path
  // must set #statGates from activeGateCount/gateStats, not leave the HTML "—".
  assert.match(dashboard, /function resolveActiveGateCount\(data\)/);
  assert.match(dashboard, /function renderStats\(data\)/);
  assert.match(dashboard, /activeGateCount/);
  assert.match(dashboard, /document\.getElementById\('statGates'\)\.textContent = gateCount/);
  // On /v1/dashboard failure, never leave the placeholder dash if still blank.
  assert.match(dashboard, /gatesEl\.textContent === '—'/);
  assert.match(dashboard, /gatesEl\.textContent = 'Unavailable'/);
  // Dashboard payload path uses resolveActiveGateCount (not `length || totalGates`
  // which mis-handles zeros).
  assert.match(dashboard, /function renderDashboardData\(data\)/);
  assert.match(dashboard, /resolveActiveGateCount\(data\)/);
  assert.doesNotMatch(
    dashboard,
    /statGates'\)\.textContent = gates\.length \|\| gateStats\.totalGates \|\| 0/,
  );
  assert.match(dashboard, /id="statGates"/);
});

test('dashboard has noindex and meta description for SEO safety', () => {
  const dashboard = readDashboard();
  assert.match(dashboard, /noindex/, 'dashboard must have noindex to prevent Google indexing a Pro-only page');
  assert.match(dashboard, /<meta name="description"/, 'dashboard must have meta description');
  assert.match(dashboard, /rel="canonical"/, 'dashboard must have canonical URL');
});

test('dashboard inline script parses after generated-view additions', () => {
  assert.doesNotThrow(() => new vm.Script(readDashboardScript()));
});

test('dashboard demo keeps paid and revenue placeholders evidence-safe', () => {
  const dashboard = readDashboard();

  assert.match(dashboard, /Sample demo data below\./);
  assert.match(dashboard, /Paid and revenue fields stay hidden until hosted evidence loads\./);
  assert.match(dashboard, /Awaiting evidence/);
  assert.match(dashboard, /demo mode never invents forecast dollars/);
  assert.doesNotMatch(dashboard, /\$128\.00/);
  assert.doesNotMatch(dashboard, /1 paid order/);
  assert.doesNotMatch(dashboard, /opportunity \$49\.00/);
  assert.doesNotMatch(dashboard, /Live demo data below\./);
});

test('dashboard hides sign-in button and sign-in copy when signed in and renders a single Finish setup bar keyed on first block', () => {
  const dashboard = readDashboard();
  const installHtml = fs.readFileSync(path.join(__dirname, '..', 'public', 'install.html'), 'utf8');

  assert.match(dashboard, /function syncAuthBarVisibility\(state, options\)/);
  assert.equal((dashboard.match(/id="upNextCard"/g) || []).length, 1, 'must have exactly one Finish setup bar');
  assert.equal((dashboard.match(/data-finish-setup-bar="true"/g) || []).length, 1, 'no second setup banner');
  assert.match(dashboard, /id="upNextActionBtn" href="\/install"/);
  assert.equal((dashboard.match(/<ol>[\s\S]*?<\/ol>/g) || []).filter((l) => /Install ThumbGate for your agent\./.test(l)).length, 1, 'setup card lists the steps once');
  assert.match(dashboard, /Takes under 5 minutes/);
  assert.match(dashboard, /thumbgate quickstart/);
  assert.match(installHtml, /id="quickstart"/);
  assert.match(installHtml, /thumbgate quickstart/);
  assert.match(dashboard, /id="gateStatusChips"/);
  assert.match(dashboard, /data-chip-count="blocked-today"/);
  assert.match(dashboard, /data-chip-count="warned-today"/);
  assert.match(dashboard, /data-chip-count="active-gates"/);
  assert.match(dashboard, /function chatRenderModelRoute\(data\)/);
  assert.match(dashboard, /id="lessonStorageFooter"/);
  assert.match(dashboard, /100% On-Device Private Memory/);
});

test('dashboard never paints a signed-out bar or a 0 B footer while the session is still resolving', () => {
  const dashboard = readDashboard();
  // First paint: neutral checking state, sign-in controls hidden by CSS until syncAuthBarVisibility runs.
  assert.match(dashboard, /<div class="auth-bar" id="authBar" data-auth-state="resolving">/);
  assert.match(dashboard, /<span id="authTitle"[^>]*>Checking your session…<\/span>/);
  assert.match(dashboard, /\.auth-bar\[data-auth-state="resolving"\] #dashboardSsoButtons/);
  assert.match(dashboard, /\.auth-bar\[data-auth-state="resolving"\] #disconnectBtn/);
  assert.match(dashboard, /authBarEl\.removeAttribute\('data-auth-state'\)/);
  // Footer stays hidden and empty until real (or demo) storage numbers render.
  assert.match(dashboard, /<footer id="lessonStorageFooter" hidden /);
  assert.match(dashboard, /<span id="lessonStorageSummary"><\/span>/);
  // A signed-in cookie session shows "Signed in" right away, not "Sign in to ThumbGate".
  assert.match(dashboard, /earlyTitle\.textContent = opts\.ssoEmail \? `Signed in \(\$\{opts\.ssoEmail\}\)` : 'Signed in'/);
  // Signed-out and failed session checks leave the resolving state.
  const boot = dashboard.slice(dashboard.indexOf("projectFetch('/v1/auth/session', { credentials: 'include' })"));
  assert.equal((boot.match(/syncAuthBarVisibility\('signed_out'\)/g) || []).length >= 2, true);
});

test('recent checks explain the risk and offer a copy-only instruction for the selected event', async () => {
  const dash = readDashboard();
  const guide = dash.slice(dash.indexOf('function correctionFor('), dash.indexOf('function renderDashboardData('));
  const ids = Object.fromEntries([...dash.matchAll(/id="(tg\w+)"/g)].map(([, id]) => [id, {
    dataset: {}, replaceChildren(...items) { this.items = items; },
  }]));
  const copies = [];
  const ctx = {
    document: { getElementById: id => ids[id], createElement: () => ({}) },
    navigator: { clipboard: { writeText: async text => copies.push(text) } },
  };
  vm.runInNewContext(guide, ctx);
  const show = ctx.renderCorrectionGuide;
  const reset = { decision: 'deny', gateId: 'git-reset-hard', timestamp: '2026-12-25T10:00:00Z', command: 'private' };
  const warn = { ...reset, decision: 'warn', gateId: 'outbound-email-send', timestamp: '2026-12-25T09:00:00Z' };
  show([null, { ...reset, decision: 'allow' }, { ...warn, timestamp: 'invalid' }]);
  assert.equal(ids.tgReview.hidden, true);
  show([reset, warn]);
  assert.equal(ids.tgReview.hidden, false);
  assert.equal(ids.tgHistory.items.length, 2);
  assert.match(ids.tgDecision.textContent, /blocked this attempt/);
  assert.match(ids.tgRisk.textContent, /erase work/);
  assert.equal(copies.length, 0);
  await ids.tgCopy.onclick();
  assert.deepEqual(copies, [ids.tgSuggestion.textContent]);
  assert.doesNotMatch(copies[0], /private/);
  show([reset, warn]);
  assert.match(ids.tgCopyStatus.textContent, /Copied/);
  ids.tgHistory.selectedIndex = 1;
  ids.tgHistory.value = ids.tgHistory.items[1].value;
  ids.tgHistory.onchange();
  assert.match(ids.tgDecision.textContent, /could still run/);
  assert.match(ids.tgSuggestion.textContent, /Check whether.*Do not send or resend/);
  ctx.navigator.clipboard = null;
  await ids.tgCopy.onclick();
  assert.match(ids.tgCopyStatus.textContent, /manually/);
  show([{ ...reset, gateId: 'constructor' }]);
  assert.match(ids.tgRisk.textContent, /safety rule/);
  show(undefined);
  assert.equal(ids.tgReview.hidden, true);
  assert.equal(ids.tgHistory.items.length, 0);
  assert.equal(ids.tgCopy.onclick, null);
  assert.equal(ids.tgSuggestion.textContent, '');
});

test('homepage and dashboard use the same labeled, reduced-motion-friendly problem and solution icons', () => {
  const home = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
  for (const page of [home, readDashboard()]) {
    assert.match(page, /<b>Problem<\/b>[\s\S]*<b>Suggested solution<\/b>/);
    assert.equal((page.match(/class="tg-hand"/g) || []).length, 2);
    assert.match(page, /@media \(prefers-reduced-motion:no-preference\) \{\s*\.tg-hand \{ animation:tgDip[^}]*\}\s*\.tg-next .tg-hand \{ animation:tgLift/);
  }
});
