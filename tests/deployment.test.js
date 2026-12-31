/**
 * Deployment tests — Phase 13
 * Verifies: /health endpoint, unauthenticated access, env var wiring
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');
const { execFileSync } = require('node:child_process');

const tmpFeedbackDir = fs.mkdtempSync(path.join(os.tmpdir(), 'thumbgate-deploy-test-'));
process.env.THUMBGATE_FEEDBACK_DIR = tmpFeedbackDir;
process.env.THUMBGATE_BUILD_METADATA_PATH = path.join(tmpFeedbackDir, 'build-metadata.json');
fs.writeFileSync(
  process.env.THUMBGATE_BUILD_METADATA_PATH,
  JSON.stringify({ buildSha: 'deploy-test-build-sha', generatedAt: '2026-03-20T00:00:00.000Z' }, null, 2)
);
process.env.THUMBGATE_BUILD_SHA = 'deploy-test-env-build-sha';
process.env.THUMBGATE_BUILD_GENERATED_AT = '2026-03-21T00:00:00.000Z';
// Use insecure mode so auth doesn't interfere with /health unauthenticated check
process.env.THUMBGATE_ALLOW_INSECURE = 'true';

const { createApiServer, startServer } = require('../src/api/server');
const pkg = require('../package.json');
const PROJECT_ROOT = path.join(__dirname, '..');
const DEPLOY_SCOPE_SCRIPT = path.join(PROJECT_ROOT, 'scripts', 'deploy-scope.sh');

let handle;
let deployOrigin = '';

function deployUrl(pathname = '/') {
  return new URL(pathname, deployOrigin).toString();
}

function runDeployScopeFixture(changePath, eventName = 'push', beforeShaOverride = null, deployedSha = null, recentSubmitSha = null, extraEnv = {}) {
  const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'thumbgate-deploy-scope-'));
  const githubOutput = path.join(repoDir, 'github-output.txt');
  const jsonOutput = path.join(repoDir, 'deploy-scope.json');

  try {
    execFileSync('git', ['init'], { cwd: repoDir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'deploy-scope@example.test'], { cwd: repoDir });
    execFileSync('git', ['config', 'user.name', 'Deploy Scope Test'], { cwd: repoDir });
    // Root cause of #2774: background `git gc --auto` can hold a handle open
    // in .git/objects just long enough for teardown's rmSync to race it.
    // Disabling auto-gc for this short-lived fixture removes the race instead
    // of only retrying around it.
    execFileSync('git', ['config', 'gc.auto', '0'], { cwd: repoDir });

    fs.writeFileSync(path.join(repoDir, 'README.md'), 'initial\n');
    execFileSync('git', ['add', '.'], { cwd: repoDir });
    execFileSync('git', ['commit', '-m', 'initial'], { cwd: repoDir, stdio: 'ignore' });
    const beforeSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoDir, encoding: 'utf8' }).trim();

    const fullChangePath = path.join(repoDir, changePath);
    fs.mkdirSync(path.dirname(fullChangePath), { recursive: true });
    fs.writeFileSync(fullChangePath, 'changed\n');
    execFileSync('git', ['add', '.'], { cwd: repoDir });
    execFileSync('git', ['commit', '-m', `change ${changePath}`], { cwd: repoDir, stdio: 'ignore' });
    const headSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoDir, encoding: 'utf8' }).trim();
    const resolvedDeployedSha = deployedSha === '__HEAD__' ? headSha : (deployedSha || '');
    const resolvedRecentSubmitSha = recentSubmitSha === '__HEAD__' ? headSha : (recentSubmitSha || '');

    execFileSync('bash', [DEPLOY_SCOPE_SCRIPT], {
      cwd: repoDir,
      env: {
        ...process.env,
        BEFORE_SHA: beforeShaOverride || beforeSha,
        HEAD_SHA: headSha,
        EVENT_NAME: eventName,
        GITHUB_OUTPUT: githubOutput,
        DEPLOY_SCOPE_OUTPUT_JSON: jsonOutput,
        // Hermetic: never let the real /health be curled during unit tests.
        // Empty = "deployed SHA unknown" (preserves historical skip behaviour).
        RAILWAY_HEALTHCHECK_URL: '',
        DEPLOY_SCOPE_DEPLOYED_SHA: resolvedDeployedSha,
        DEPLOY_SCOPE_RECENT_SUBMIT_SHA: resolvedRecentSubmitSha,
        // Manual-dispatch inputs; tests opt in through extraEnv.
        DISPATCH_URGENT: '',
        DISPATCH_REASON: '',
        DISPATCH_REF: '',
        ...extraEnv,
      },
      stdio: 'pipe',
    });

    return JSON.parse(fs.readFileSync(jsonOutput, 'utf8'));
  } finally {
    // Best-effort cleanup only (issue #2774): gc.auto=0 above removes the
    // dominant root cause, and this retries transient APFS ENOTEMPTY
    // failures observed under Node 26 as defense in depth — but an
    // intermittent lingering-process hold can occasionally outlast even a
    // generous retry budget. This directory is a unique mkdtempSync path
    // never reused by another test, so a failed cleanup has no effect on
    // test correctness or isolation — only on how much scratch disk briefly
    // lingers. Warn instead of failing the test.
    try {
      fs.rmSync(repoDir, {
        recursive: true,
        force: true,
        maxRetries: 10,
        retryDelay: 100,
      });
    } catch (error) {
      process.stderr.write(`[test cleanup] best-effort rmSync failed for ${repoDir}: ${error.message}\n`);
    }
  }
}

test.before(async () => {
  handle = await startServer({ port: 0 });
  deployOrigin = `http://localhost:${handle.port}`;
});

test.after(async () => {
  await new Promise((resolve) => handle.server.close(resolve));
  fs.rmSync(tmpFeedbackDir, { recursive: true, force: true });
  delete process.env.THUMBGATE_BUILD_METADATA_PATH;
  delete process.env.THUMBGATE_BUILD_SHA;
  delete process.env.THUMBGATE_BUILD_GENERATED_AT;
});

test('GET /health returns 200 without authentication', async () => {
  // No Authorization header — health must be publicly accessible for Railway probes
  const res = await fetch(deployUrl('/health'));
  assert.equal(res.status, 200);
});

test('GET /health returns status ok', async () => {
  const res = await fetch(deployUrl('/health'));
  const body = await res.json();
  assert.equal(body.status, 'ok');
  assert.ok(body.deployment);
  assert.equal(typeof body.deployment.appOrigin, 'string');
  assert.equal(typeof body.deployment.billingApiBaseUrl, 'string');
});

test('GET /health returns package version', async () => {
  const res = await fetch(deployUrl('/health'));
  const body = await res.json();
  assert.equal(body.version, pkg.version);
});

test('GET /health returns stamped build metadata (file wins over env per precedence inversion)', async () => {
  // Precedence inversion (2026-05-20): the immutable JSON file baked into the
  // Docker image at build time wins over runtime env vars. Test setup writes
  // 'deploy-test-build-sha' to the file AND sets THUMBGATE_BUILD_SHA='deploy-test-env-build-sha'
  // — file value is what /health must report. Old (env-wins) precedence let
  // a stale Railway env var shadow the freshly-stamped image artifact.
  const res = await fetch(deployUrl('/health'));
  const body = await res.json();
  assert.equal(body.buildSha, 'deploy-test-build-sha');
});

test('GET /health returns numeric uptime', async () => {
  const res = await fetch(deployUrl('/health'));
  const body = await res.json();
  assert.equal(typeof body.uptime, 'number');
  assert.ok(body.uptime >= 0, 'uptime must be non-negative');
});

test('GET /health content-type is application/json', async () => {
  const res = await fetch(deployUrl('/health'));
  const ct = res.headers.get('content-type') || '';
  assert.ok(ct.includes('application/json'), `expected application/json, got: ${ct}`);
});

test('POST /v1/telemetry/ping with Sec-GPC: 1 does not persist (two-sided with no-signal write)', async () => {
  const telemetryPath = path.join(tmpFeedbackDir, 'telemetry-pings.jsonl');
  const before = fs.existsSync(telemetryPath)
    ? fs.readFileSync(telemetryPath, 'utf8').trim().split('\n').filter(Boolean).length
    : 0;

  const blocked = await fetch(deployUrl('/v1/telemetry/ping'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Sec-GPC': '1' },
    body: JSON.stringify({
      eventType: 'page_view',
      clientType: 'web',
      visitorId: 'gpc-http-blocked',
      source: 'homepage',
    }),
  });
  assert.equal(blocked.status, 204, 'opt-out still returns 204 so the client cannot fingerprint the discard');

  const afterBlock = fs.existsSync(telemetryPath)
    ? fs.readFileSync(telemetryPath, 'utf8').trim().split('\n').filter(Boolean).length
    : 0;
  assert.equal(afterBlock, before, 'Sec-GPC must not append a row');

  const allowed = await fetch(deployUrl('/v1/telemetry/ping'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      eventType: 'page_view',
      clientType: 'web',
      visitorId: 'gpc-http-allowed',
      source: 'homepage',
    }),
  });
  assert.equal(allowed.status, 204);
  const afterAllow = fs.readFileSync(telemetryPath, 'utf8').trim().split('\n').filter(Boolean);
  assert.equal(afterAllow.length, before + 1, 'absent GPC the same endpoint must still persist');
  assert.match(afterAllow[afterAllow.length - 1], /gpc-http-allowed/);
});

test('POST /v1/telemetry/ping returns 204 without auth', async () => {
  const payload = JSON.stringify({ installId: 'test-install-123', version: '0.7.0', platform: 'darwin', nodeVersion: 'v20.0.0' });
  const res = await fetch(deployUrl('/v1/telemetry/ping'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: payload,
  });
  assert.strictEqual(res.status, 204, 'Telemetry ping should return 204');
  assert.equal(res.headers.get('access-control-allow-origin'), '*');

  const telemetryPath = path.join(tmpFeedbackDir, 'telemetry-pings.jsonl');
  assert.equal(fs.existsSync(telemetryPath), true);
  const lines = fs.readFileSync(telemetryPath, 'utf8').trim().split('\n').filter(Boolean);
  const entry = JSON.parse(lines[lines.length - 1]);
  assert.equal(entry.clientType, 'cli');
  assert.equal(entry.eventType, 'cli_init');
  assert.equal(entry.installId, 'test-install-123');
});

test('OPTIONS /v1/telemetry/ping returns CORS headers without auth', async () => {
  const res = await fetch(deployUrl('/v1/telemetry/ping'), {
    method: 'OPTIONS',
    headers: {
      origin: 'https://app.example.com',
      'access-control-request-method': 'POST',
      'access-control-request-headers': 'content-type',
    },
  });
  assert.equal(res.status, 204);
  assert.equal(res.headers.get('access-control-allow-origin'), '*');
  assert.match(String(res.headers.get('access-control-allow-methods')), /POST/);
});

test('web telemetry persists acquisition and attribution fields', async () => {
  const res = await fetch(deployUrl('/v1/telemetry/ping'), {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      referer: 'https://search.example/thumbgate',
    },
    body: JSON.stringify({
      eventType: 'checkout_start',
      clientType: 'web',
      acquisitionId: 'acq_deploy_1',
      visitorId: 'visitor_deploy_1',
      sessionId: 'session_deploy_1',
      source: 'website',
      utmSource: 'website',
      utmMedium: 'cta_button',
      utmCampaign: 'deploy_launch',
      ctaId: 'pricing_pro',
      page: '/',
    }),
  });
  assert.equal(res.status, 204);

  const telemetryPath = path.join(tmpFeedbackDir, 'telemetry-pings.jsonl');
  const lines = fs.readFileSync(telemetryPath, 'utf8').trim().split('\n').filter(Boolean);
  const entry = JSON.parse(lines[lines.length - 1]);
  assert.equal(entry.acquisitionId, 'acq_deploy_1');
  assert.equal(entry.referrerHost, 'search.example');
  assert.equal(entry.utmCampaign, 'deploy_launch');
  assert.equal(entry.ctaId, 'pricing_pro');
});

test('PORT env var controls listen port (server started on custom port)', async () => {
  // Already running on the assigned port — this test confirms it responded there.
  const res = await fetch(deployUrl('/health'));
  assert.equal(res.status, 200);
});

test('THUMBGATE_ALLOW_INSECURE=true bypasses API key requirement', async () => {
  // No Authorization header; if API key bypass is broken, this returns 401
  const res = await fetch(deployUrl('/v1/feedback/stats'));
  assert.equal(res.status, 200);
});

test('createApiServer fails fast when THUMBGATE_API_KEY is missing in secure mode', () => {
  const previousApiKey = process.env.THUMBGATE_API_KEY;
  const previousAllowInsecure = process.env.THUMBGATE_ALLOW_INSECURE;

  delete process.env.THUMBGATE_API_KEY;
  delete process.env.THUMBGATE_ALLOW_INSECURE;

  try {
    assert.throws(() => createApiServer(), /THUMBGATE_API_KEY is required unless THUMBGATE_ALLOW_INSECURE=true/);
  } finally {
    if (previousApiKey === undefined) delete process.env.THUMBGATE_API_KEY;
    else process.env.THUMBGATE_API_KEY = previousApiKey;

    if (previousAllowInsecure === undefined) delete process.env.THUMBGATE_ALLOW_INSECURE;
    else process.env.THUMBGATE_ALLOW_INSECURE = previousAllowInsecure;
  }
});

test('feedback endpoint returns valid JSON under insecure mode', async () => {
  const res = await fetch(deployUrl('/v1/feedback/stats'));
  const body = await res.json();
  assert.ok(typeof body === 'object' && body !== null, 'response must be a JSON object');
});

test('CI workflow stays test-only and leaves Railway deploys to the dedicated workflow', () => {
  const workflow = fs.readFileSync(path.join(PROJECT_ROOT, '.github', 'workflows', 'ci.yml'), 'utf8');

  assert.doesNotMatch(workflow, /Check Railway deployment configuration/);
  assert.doesNotMatch(workflow, /railway up/);
  assert.doesNotMatch(workflow, /RAILWAY_PROJECT_ID/);
  assert.doesNotMatch(workflow, /https:\/\/thumbgate-710216278770\.us-central1\.run\.app\/health/);
});

test('CI Node 20 keeps better-sqlite3 on a release that still runs there', () => {
  const workflow = fs.readFileSync(path.join(PROJECT_ROOT, '.github', 'workflows', 'ci.yml'), 'utf8');
  assert.match(workflow, /node-version:\s*'20'/);
  // 13.0.3 declares node >=22. Loading it on the CI Node 20 job
  // segfaults inside feedback-loop and prompt-eval (exit 139).
  assert.match(pkg.dependencies['better-sqlite3'], /^\^12\./);
});

test('CI workflow enforces and uploads prompt and task-outcome evaluation artifacts', () => {
  const workflow = fs.readFileSync(path.join(PROJECT_ROOT, '.github', 'workflows', 'ci.yml'), 'utf8');

  assert.match(workflow, /name:\s*Run evaluation regression gates/);
  assert.match(workflow, /if:\s*always\(\)/);
  assert.match(workflow, /node scripts\/prompt-eval\.js --min-score=100 --synthetic --synthetic-variants=1 --baseline=config\/evals\/prompt-eval-baseline\.json --require-no-regressions/);
  assert.match(workflow, /node scripts\/agent-outcome-eval\.js --baseline=config\/evals\/agent-outcomes-baseline\.json --output=proof\/agent-outcome-eval-report\.json/);
  assert.match(workflow, /GITHUB_STEP_SUMMARY/);
  assert.match(workflow, /proof\/prompt-eval-report\.json/);
  assert.match(workflow, /proof\/prompt-eval-suite\.generated\.json/);
  assert.match(workflow, /proof\/agent-outcome-eval-report\.json/);
  assert.match(workflow, /Synthetic cases: /);
});

test('runtime Docker image installs git for operational integrity checks', () => {
  const dockerfile = fs.readFileSync(path.join(PROJECT_ROOT, 'Dockerfile'), 'utf8');

  // Migrated 2026-05-20: node:20-alpine → node:22-bookworm-slim to get
  // prebuilt better-sqlite3 binaries (Node 20 has no prebuilds in 12.10.0,
  // and Alpine has no musl prebuilds either). bookworm-slim is glibc/debian,
  // so install git via apt instead of apk.
  assert.match(dockerfile, /FROM node:22-bookworm-slim AS runtime/);
  assert.match(dockerfile, /apt-get install[^\n]*\bgit\b/);
});

test('GCP adapter image uses the same supported Node base as the runtime image', () => {
  const dockerfile = fs.readFileSync(path.join(PROJECT_ROOT, 'adapters', 'gcp', 'Dockerfile'), 'utf8');

  assert.match(dockerfile, /^FROM node:22-bookworm-slim$/m);
});

test('runtime Docker image copies the canonical OpenAPI spec used by hosted GPT Actions import', () => {
  const dockerfile = fs.readFileSync(path.join(PROJECT_ROOT, 'Dockerfile'), 'utf8');

  // The spec lives at config/openapi/openapi.yaml (moved off the repository root on 2026-12-16),
  // so the image gets it through the config/ copy.
  assert.match(dockerfile, /COPY config\/ \.\/config\//);
  assert.ok(fs.existsSync(path.join(PROJECT_ROOT, 'config', 'openapi', 'openapi.yaml')));
});

test('Deploy to Railway workflow is the single authoritative Railway deploy lane', () => {
  const workflow = fs.readFileSync(path.join(PROJECT_ROOT, '.github', 'workflows', 'deploy-railway.yml'), 'utf8');

  assert.match(workflow, /Check Railway deployment configuration/);
  assert.match(workflow, /missing required deploy config/);
  assert.match(workflow, /missing required runtime secrets/);
  assert.match(workflow, /THUMBGATE_API_KEY/);
  assert.match(workflow, /Enforce deploy policy/);
  assert.match(workflow, /node scripts\/deploy-policy\.js --profiles=billing,deploy/);
  assert.match(workflow, /name: Verify deploy SHA owns the package version/);
  assert.match(workflow, /node scripts\/verify-npm-githead\.js/);
  assert.match(workflow, /--allow-unpublished/);
  assert.match(workflow, /steps\.railway-config\.outputs\.enabled == 'true'/);
  assert.match(workflow, /RAILWAY_PROJECT_ID/);
  assert.match(workflow, /RAILWAY_ENVIRONMENT_ID/);
  assert.match(workflow, /RAILWAY_HEALTHCHECK_URL/);
  assert.match(workflow, /RAILWAY_HEALTHCHECK_MAX_ATTEMPTS/);
  assert.match(workflow, /RAILWAY_HEALTHCHECK_SLEEP_SECONDS/);
  assert.match(workflow, /RAILWAY_HEALTHCHECK_CONNECT_TIMEOUT_SECONDS/);
  assert.match(workflow, /RAILWAY_HEALTHCHECK_MAX_TIME_SECONDS/);
  assert.match(workflow, /RAILWAY_LOG_LINES/);
  assert.match(workflow, /RAILWAY_HTTP_LOG_LINES/);
  assert.match(workflow, /RAILWAY_SYNC_VARIABLES/);
  assert.match(workflow, /RAILWAY_VARIABLE_SYNC_REQUIRED/);
  assert.match(workflow, /RAILWAY_VARIABLE_COMMAND_TIMEOUT_SECONDS/);
  assert.match(workflow, /RAILWAY_DEPLOY_COMMAND_TIMEOUT_SECONDS/);
  assert.match(workflow, /bash scripts\/deploy-scope\.sh/);
  assert.match(workflow, /Upload deploy scope evidence/);
  assert.match(workflow, /secrets\.THUMBGATE_API_KEY/);
  assert.match(workflow, /RESEND_API_KEY:\s*\$\{\{\s*secrets\.RESEND_API_KEY\s*\}\}/);
  assert.match(workflow, /THUMBGATE_TRIAL_EMAIL_FROM:\s*\$\{\{\s*secrets\.THUMBGATE_TRIAL_EMAIL_FROM\s*\|\|\s*vars\.THUMBGATE_TRIAL_EMAIL_FROM\s*\}\}/);
  assert.match(workflow, /vars\.THUMBGATE_PUBLIC_APP_ORIGIN \|\| 'https:\/\/thumbgate-production\.up\.railway\.app'/);
  assert.match(workflow, /vars\.THUMBGATE_BILLING_API_BASE_URL \|\| vars\.THUMBGATE_PUBLIC_APP_ORIGIN \|\| 'https:\/\/thumbgate-production\.up\.railway\.app'/);
  assert.match(workflow, /THUMBGATE_PUBLIC_APP_ORIGIN/);
  assert.match(workflow, /THUMBGATE_BILLING_API_BASE_URL/);
  assert.match(workflow, /THUMBGATE_CHECKOUT_FALLBACK_URL:\s*\$\{\{\s*vars\.THUMBGATE_CHECKOUT_FALLBACK_URL\s*\}\}/);
  assert.match(workflow, /railway variables set --skip-deploys THUMBGATE_API_KEY=/);
  assert.match(workflow, /railway variables set --skip-deploys THUMBGATE_BUILD_SHA=/);
  assert.match(workflow, /railway variables set --skip-deploys STRIPE_WEBHOOK_SECRET=/);
  assert.match(workflow, /railway variables set --skip-deploys RESEND_API_KEY=/);
  assert.match(workflow, /railway variables set --skip-deploys THUMBGATE_TRIAL_EMAIL_FROM=/);
  assert.match(workflow, /railway variables set --skip-deploys THUMBGATE_CHECKOUT_FALLBACK_URL=/);
  assert.match(workflow, /railway up/);
  assert.match(workflow, /--ci/);
  assert.match(workflow, /--detach/);
  assert.match(workflow, /--project "\$RAILWAY_PROJECT_ID"/);
  assert.match(workflow, /--environment "\$RAILWAY_ENVIRONMENT_ID"/);
  assert.match(workflow, /RAILWAY_HEALTHCHECK_MAX_ATTEMPTS:\s*\$\{\{\s*vars\.RAILWAY_HEALTHCHECK_MAX_ATTEMPTS\s*\|\|\s*'48'\s*\}\}/);
  assert.match(workflow, /RAILWAY_HEALTHCHECK_CONNECT_TIMEOUT_SECONDS:\s*\$\{\{\s*vars\.RAILWAY_HEALTHCHECK_CONNECT_TIMEOUT_SECONDS\s*\|\|\s*'5'\s*\}\}/);
  assert.match(workflow, /RAILWAY_HEALTHCHECK_MAX_TIME_SECONDS:\s*\$\{\{\s*vars\.RAILWAY_HEALTHCHECK_MAX_TIME_SECONDS\s*\|\|\s*'20'\s*\}\}/);
  assert.doesNotMatch(workflow, /secrets\.THUMBGATE_API_KEY\s*\|\|/);
  assert.doesNotMatch(workflow, /vars\.THUMBGATE_PUBLIC_APP_ORIGIN\s*\|\|\s*vars\./);
  assert.doesNotMatch(workflow, /https:\/\/thumbgate-710216278770\.us-central1\.run\.app\/health/);
});

test('Deploy to Railway workflow waits long enough to verify the promoted build SHA', () => {
  const workflow = fs.readFileSync(path.join(PROJECT_ROOT, '.github', 'workflows', 'deploy-railway.yml'), 'utf8');

  assert.match(workflow, /Stamp immutable build metadata/);
  assert.match(workflow, /node scripts\/build-metadata\.js --sha "\$GITHUB_SHA" --output config\/build-metadata\.json/);
  assert.match(workflow, /railway up --ci --detach --project "\$RAILWAY_PROJECT_ID" --environment "\$RAILWAY_ENVIRONMENT_ID"/);
  assert.match(workflow, /--detach/);
  assert.match(workflow, /RAILWAY_HEALTHCHECK_MAX_ATTEMPTS:\s*\$\{\{\s*vars\.RAILWAY_HEALTHCHECK_MAX_ATTEMPTS\s*\|\|\s*'48'\s*\}\}/);
  assert.match(workflow, /RAILWAY_HEALTHCHECK_SLEEP_SECONDS:\s*\$\{\{\s*vars\.RAILWAY_HEALTHCHECK_SLEEP_SECONDS\s*\|\|\s*'10'\s*\}\}/);
  assert.match(workflow, /RAILWAY_HEALTHCHECK_CONNECT_TIMEOUT_SECONDS:\s*\$\{\{\s*vars\.RAILWAY_HEALTHCHECK_CONNECT_TIMEOUT_SECONDS\s*\|\|\s*'5'\s*\}\}/);
  assert.match(workflow, /RAILWAY_HEALTHCHECK_MAX_TIME_SECONDS:\s*\$\{\{\s*vars\.RAILWAY_HEALTHCHECK_MAX_TIME_SECONDS\s*\|\|\s*'20'\s*\}\}/);
  assert.match(workflow, /MAX_ATTEMPTS="\$\{RAILWAY_HEALTHCHECK_MAX_ATTEMPTS:-48\}"/);
  assert.match(workflow, /SLEEP_SECONDS="\$\{RAILWAY_HEALTHCHECK_SLEEP_SECONDS:-10\}"/);
  assert.match(workflow, /CONNECT_TIMEOUT_SECONDS="\$\{RAILWAY_HEALTHCHECK_CONNECT_TIMEOUT_SECONDS:-5\}"/);
  assert.match(workflow, /MAX_TIME_SECONDS="\$\{RAILWAY_HEALTHCHECK_MAX_TIME_SECONDS:-20\}"/);
  assert.match(workflow, /Per-attempt probe budget: connect timeout \$\{CONNECT_TIMEOUT_SECONDS\}s, max time \$\{MAX_TIME_SECONDS\}s\./);
  assert.match(workflow, /curl --connect-timeout "\$CONNECT_TIMEOUT_SECONDS" --max-time "\$MAX_TIME_SECONDS" -sS -o "\$RESPONSE_FILE" -w "%\{http_code\}" "\$RAILWAY_HEALTHCHECK_URL"/);
  assert.match(workflow, /Observed build SHA/);
  assert.match(workflow, /Expected build SHA/);
});

test('Deploy to Railway hard-gates build health and keeps revenue readiness advisory with evidence', () => {
  const workflow = fs.readFileSync(path.join(PROJECT_ROOT, '.github', 'workflows', 'deploy-railway.yml'), 'utf8');
  const healthIndex = workflow.indexOf('name: Verify deployment health');
  const behaviorIndex = workflow.indexOf('name: Verify authenticated production behavior');
  const packageOwnershipIndex = workflow.indexOf('name: Verify deployed package ownership after publication');
  const revenueIndex = workflow.indexOf('name: Verify revenue and buyer-path readiness');
  const evidenceIndex = workflow.indexOf('name: Upload revenue observability evidence');

  assert.notEqual(healthIndex, -1);
  assert.ok(behaviorIndex > healthIndex, 'authenticated behavior must inspect the exact promoted SHA');
  assert.ok(packageOwnershipIndex > behaviorIndex, 'final package ownership must be rechecked after production behavior');
  const ownershipStep = workflow.slice(packageOwnershipIndex, workflow.indexOf('      - name:', packageOwnershipIndex + 20));
  assert.match(ownershipStep, /node scripts\/verify-npm-githead\.js/);
  assert.match(ownershipStep, /--expected-sha="\$GITHUB_SHA"/);
  assert.match(ownershipStep, /--max-attempts=(?:[3-9][0-9]|[1-9][0-9]{2,})/);
  assert.match(ownershipStep, /--allow-unpublished/, 'content merges between npm releases must not red the Railway Deploy workflow');
  assert.ok(revenueIndex > healthIndex, 'revenue readiness must inspect the promoted build after SHA verification');
  assert.ok(revenueIndex > behaviorIndex, 'revenue readiness follows the hard authenticated behavior gate');
  assert.ok(evidenceIndex > revenueIndex, 'revenue evidence upload must follow the advisory probe');
  const healthStep = workflow.slice(healthIndex, revenueIndex);
  const revenueStep = workflow.slice(revenueIndex, evidenceIndex);
  assert.doesNotMatch(healthStep, /continue-on-error:\s*true/, 'deployment SHA health remains fail-closed');
  assert.match(healthStep, /node scripts\/prove-production-authenticated\.js/);
  assert.match(healthStep, /--expected-sha="\$GITHUB_SHA"/);
  assert.match(revenueStep, /continue-on-error:\s*true/);
  assert.match(revenueStep, /railway run \\/);
  assert.match(revenueStep, /--project "\$RAILWAY_PROJECT_ID"/);
  assert.match(revenueStep, /--environment "\$RAILWAY_ENVIRONMENT_ID"/);
  assert.match(revenueStep, /--no-local/);
  assert.match(revenueStep, /node scripts\/revenue-observability-doctor\.js --json/);
  assert.match(revenueStep, /> revenue-observability-doctor\.json/);
  assert.match(revenueStep, /globalRevenueClaimVerified !== false/);
  assert.match(revenueStep, /::warning::Revenue and buyer-path readiness is blocked \(advisory; deploy health already verified\)/);
  assert.match(revenueStep, /revenue_ready=false.*GITHUB_OUTPUT/s);
  assert.match(revenueStep, /revenue_ready=true.*GITHUB_OUTPUT/s);
  assert.match(workflow, /name: Upload revenue observability evidence/);
  assert.match(workflow, /revenue-observability-\$\{\{\s*github\.run_id\s*\}\}/);
  assert.match(workflow, /if-no-files-found: warn/);
});

test('Deploy to Railway workflow fails closed on the reviewed public conversion-surface contract', () => {
  const workflow = fs.readFileSync(path.join(PROJECT_ROOT, '.github', 'workflows', 'deploy-railway.yml'), 'utf8');
  const revenueGate = workflow.indexOf('name: Verify revenue and buyer-path readiness');
  const surfaceGate = workflow.indexOf('name: Verify public conversion surfaces');
  const surfaceArtifact = workflow.indexOf('name: Upload public conversion-surface evidence');

  assert.ok(revenueGate >= 0, 'advisory revenue probe must exist');
  assert.ok(surfaceGate > revenueGate, 'public conversion-surface gate must run after the revenue probe');
  assert.ok(surfaceArtifact > surfaceGate, 'public conversion-surface artifact must follow its verifier');
  const surfaceStep = workflow.slice(surfaceGate, surfaceArtifact);
  assert.match(surfaceStep, /if:\s*always\(\)\s*&&\s*steps\.railway-config\.outputs\.enabled == 'true'/);
  assert.match(surfaceStep, /node scripts\/verify-marketing-pages-deployed\.js[\s\S]*?--json[\s\S]*?--prod-url="\$THUMBGATE_PUBLIC_APP_ORIGIN"[\s\S]*?> marketing-page-verification\.json/);
  assert.match(surfaceStep, /Public conversion surfaces do not match the reviewed buyer-path contract/);
  assert.match(workflow, /name:\s*public-conversion-surfaces-\$\{\{\s*github\.run_id\s*\}\}/);
  assert.match(workflow, /path:\s*marketing-page-verification\.json/);
});

test('Deploy to Railway workflow captures Railway diagnostics when health verification fails', () => {
  const workflow = fs.readFileSync(path.join(PROJECT_ROOT, '.github', 'workflows', 'deploy-railway.yml'), 'utf8');

  assert.match(workflow, /name: Capture Railway diagnostics/);
  assert.match(workflow, /if: failure\(\) && steps\.railway-config\.outputs\.enabled == 'true'/);
  assert.match(workflow, /bash scripts\/capture-railway-diagnostics\.sh railway-diagnostics/);
  assert.match(workflow, /actions\/upload-artifact@(?:v7|[0-9a-f]{40} # v7)/);
  assert.match(workflow, /railway-diagnostics-\$\{\{\s*github\.run_id\s*\}\}/);
});

test('Railway diagnostics workflow can inspect or bounce the service with the live Railway config', () => {
  const workflow = fs.readFileSync(path.join(PROJECT_ROOT, '.github', 'workflows', 'railway-diagnostics.yml'), 'utf8');

  assert.match(workflow, /name:\s*Railway Diagnostics/);
  assert.match(workflow, /workflow_dispatch:/);
  assert.match(workflow, /action:/);
  assert.match(workflow, /inspect/);
  assert.match(workflow, /restart/);
  assert.match(workflow, /redeploy/);
  assert.match(workflow, /RAILWAY_PROJECT_ID/);
  assert.match(workflow, /RAILWAY_ENVIRONMENT_ID/);
  assert.match(workflow, /RAILWAY_SERVICE/);
  assert.match(workflow, /railway restart --service "\$RAILWAY_SERVICE" --yes --json/);
  assert.match(workflow, /railway redeploy --service "\$RAILWAY_SERVICE" --yes --json/);
  assert.match(workflow, /timeout --foreground "\$\{RAILWAY_CLI_COMMAND_TIMEOUT_SECONDS\}s" railway restart/);
  assert.match(workflow, /timeout --foreground "\$\{RAILWAY_CLI_COMMAND_TIMEOUT_SECONDS\}s" railway redeploy/);
  assert.match(workflow, /bash scripts\/capture-railway-diagnostics\.sh railway-diagnostics/);
  assert.match(workflow, /actions\/upload-artifact@(?:v7|[0-9a-f]{40} # v7)/);
});

test('Railway diagnostics helper captures service status, latest logs, and a direct health probe', () => {
  const script = fs.readFileSync(path.join(PROJECT_ROOT, 'scripts', 'capture-railway-diagnostics.sh'), 'utf8');

  assert.match(script, /railway link --project "\$RAILWAY_PROJECT_ID"/);
  assert.match(script, /railway service status/);
  assert.match(script, /railway logs .*--latest --deployment --lines "\$LOG_LINES" --json/);
  assert.match(script, /railway logs .*--latest --build --lines "\$LOG_LINES" --json/);
  assert.match(script, /railway logs .*--latest --http --path \/health --status '>=500' --lines "\$HTTP_LOG_LINES" --json/);
  assert.match(script, /railway logs .*--latest --http --status '>=500' --lines "\$HTTP_LOG_LINES" --json/);
  assert.match(script, /curl \\/);
  assert.match(script, /HEALTHCHECK_URL/);
});

test('Deploy to Railway workflow retries transient Railway CLI failures before failing the lane', () => {
  const workflow = fs.readFileSync(path.join(PROJECT_ROOT, '.github', 'workflows', 'deploy-railway.yml'), 'utf8');

  assert.match(workflow, /retry_railway\(\) \{/);
  assert.match(workflow, /max_attempts=4/);
  assert.match(workflow, /set THUMBGATE_API_KEY/);
  assert.match(workflow, /set THUMBGATE_BUILD_SHA/);
  assert.match(workflow, /set THUMBGATE_BUILD_GENERATED_AT/);
  assert.match(workflow, /set THUMBGATE_PUBLIC_APP_ORIGIN/);
  assert.match(workflow, /set THUMBGATE_BILLING_API_BASE_URL/);
  assert.match(workflow, /set STRIPE_SECRET_KEY/);
  assert.match(workflow, /set STRIPE_WEBHOOK_SECRET/);
  assert.match(workflow, /set RESEND_API_KEY/);
  assert.match(workflow, /set THUMBGATE_TRIAL_EMAIL_FROM/);
  assert.match(workflow, /sync_railway_variables\(\) \{/);
  assert.match(workflow, /Railway variable sync skipped because RAILWAY_SYNC_VARIABLES is not true/);
  assert.match(workflow, /Railway variable sync failed after retries; continuing to deploy with existing Railway runtime variables/);
  assert.match(workflow, /RAILWAY_VARIABLE_SYNC_REQUIRED=true/);
  assert.match(workflow, /Health verification must still prove the new build/);
  assert.match(workflow, /RAILWAY_VARIABLE_COMMAND_KILL_AFTER_SECONDS/);
  assert.match(workflow, /RAILWAY_DEPLOY_COMMAND_MAX_ATTEMPTS/);
  assert.match(workflow, /RAILWAY_DEPLOY_COMMAND_KILL_AFTER_SECONDS/);
  assert.match(workflow, /RAILWAY_POST_FAILURE_HEALTHCHECK_MAX_ATTEMPTS/);
  assert.match(workflow, /timeout-minutes:\s*5/);
  assert.match(workflow, /timeout --foreground --kill-after="\$\{kill_after_seconds\}s" "\$\{timeout_seconds\}s" "\$@"/);
  assert.match(workflow, /deploy with railway up/);
  assert.match(workflow, /Railway command failed \(attempt \$attempt\/\$max_attempts\)/);
  assert.match(workflow, /Retrying in \$\{sleep_seconds\}s/);
  assert.match(workflow, /verify_live_build_sha_after_railway_failure\(\) \{/);
  assert.match(workflow, /Railway CLI reported a deploy failure; checking whether Railway already promoted \$GITHUB_SHA/);
  assert.match(workflow, /if ! retry_railway "deploy with railway up" railway up --ci --detach --project "\$RAILWAY_PROJECT_ID"/);
  assert.match(workflow, /Railway CLI failed after upload, but health verification proves \$GITHUB_SHA is live/);
  assert.match(workflow, /Final health status after Railway CLI failure/);
});

test('Deploy to Railway workflow skips non-runtime pushes and only deploys when runtime-serving files changed', () => {
  const workflow = fs.readFileSync(path.join(PROJECT_ROOT, '.github', 'workflows', 'deploy-railway.yml'), 'utf8');
  const scopeScript = fs.readFileSync(path.join(PROJECT_ROOT, 'scripts', 'deploy-scope.sh'), 'utf8');

  assert.match(
    workflow,
    /fetch-depth:\s*0/,
    'Railway ownership verification requires full history to prove the published npm gitHead is an ancestor',
  );
  assert.match(workflow, /name: Detect deployable changes/);
  assert.match(workflow, /BEFORE_SHA='\$\{\{\s*github\.event\.before\s*\}\}'/);
  assert.match(workflow, /HEAD_SHA="\$GITHUB_SHA"/);
  assert.match(workflow, /DEPLOY_SCOPE_OUTPUT_JSON='deploy-scope\.json'/);
  assert.match(scopeScript, /git diff --name-only "\$BEFORE_SHA" "\$HEAD_SHA"/);
  assert.match(scopeScript, /DEPLOYABLE_PATTERN='.*src\/.*public\/.*Dockerfile\$/);
  assert.ok(
    scopeScript.includes('scripts/.*\\.(js|mjs|cjs)$'),
    'scope script should only treat runtime JS script modules as deployable',
  );
  assert.ok(
    scopeScript.includes('adapters/.*\\.(js|mjs|cjs|json|ya?ml|toml)$'),
    'scope script should only treat runtime adapter files as deployable',
  );
  assert.ok(
    !scopeScript.includes("DEPLOYABLE_PATTERN='^(src/|scripts/|"),
    'scope script should not treat every scripts/ path as deployable',
  );
  assert.ok(
    !scopeScript.includes('|adapters/|'),
    'scope script should not treat adapter Markdown docs as deployable',
  );
  assert.ok(
    !scopeScript.includes('|workers/|'),
    'Railway deploy scope should not treat Cloudflare Worker changes as Railway runtime deploys',
  );
  assert.match(scopeScript, /! printf '%s\\n' "\$CHANGED_FILES" \| grep -Eq "\$DEPLOYABLE_PATTERN"/);
  assert.match(scopeScript, /should_deploy=\$SHOULD_DEPLOY/);
  assert.match(scopeScript, /SHOULD_DEPLOY=true/);
  assert.match(scopeScript, /SHOULD_DEPLOY=false/);
  // Drift guard: a non-runtime push must still deploy when prod is behind main HEAD.
  assert.match(scopeScript, /get_deployed_sha/);
  assert.match(scopeScript, /DEPLOY_SCOPE_DEPLOYED_SHA/);
  assert.match(scopeScript, /prod_behind_head/);
  assert.match(workflow, /Railway deploy skipped: no runtime-serving files changed in this push range\./);
  assert.doesNotMatch(workflow, /Railway deploy skipped: deploy-scope disabled this run\./);
});

test('deploy-scope forces a catch-up deploy when production has drifted behind main HEAD', () => {
  // Non-runtime push, but the live build SHA is behind HEAD -> must deploy to catch up.
  const behind = runDeployScopeFixture('docs/only-a-note.md', 'push', null, '0000000000000000000000000000000000000000');
  assert.equal(behind.shouldDeploy, true);
  assert.equal(behind.scopeReason, 'prod_behind_head');

  // Non-runtime push AND production already serving HEAD -> safe to skip.
  const current = runDeployScopeFixture('docs/only-a-note.md', 'push', null, '__HEAD__');
  assert.equal(current.shouldDeploy, false);
  assert.equal(current.scopeReason, 'non_runtime_changes');

  // Non-runtime push, deployed SHA unknown (no override / no reachable health) ->
  // preserve historical skip so a health blip never blocks a merge.
  const unknown = runDeployScopeFixture('docs/only-a-note.md');
  assert.equal(unknown.shouldDeploy, false);
  assert.equal(unknown.scopeReason, 'non_runtime_changes');
});

test('deploy-scope hourly schedule deploys only when production is not serving main HEAD', () => {
  const atHead = runDeployScopeFixture('src/runtime-change.js', 'schedule', null, '__HEAD__');
  assert.equal(atHead.shouldDeploy, false);
  assert.equal(atHead.scopeReason, 'scheduled_prod_at_head');

  const behind = runDeployScopeFixture('docs/only-a-note.md', 'schedule', null, '0000000000000000000000000000000000000000');
  assert.equal(behind.shouldDeploy, true);
  assert.equal(behind.scopeReason, 'scheduled_catch_up');
  // The verifier starts the batch's receipts from the build production served before this run.
  assert.equal(behind.previousDeployedSha, '0000000000000000000000000000000000000000');

  // An earlier hourly run already submitted HEAD and Railway still holds it -> do not re-upload.
  const pending = runDeployScopeFixture('docs/only-a-note.md', 'schedule', null, '0000000000000000000000000000000000000000', '__HEAD__');
  assert.equal(pending.shouldDeploy, false);
  assert.equal(pending.scopeReason, 'scheduled_head_already_submitted');

  // Live SHA unknown -> deploy rather than risk production never catching up.
  const unknown = runDeployScopeFixture('docs/only-a-note.md', 'schedule');
  assert.equal(unknown.shouldDeploy, true);
  assert.equal(unknown.scopeReason, 'scheduled_catch_up');
});

test('deploy verification covers every PR an hourly deploy shipped and stays quiet on idle hours', () => {
  const workflow = fs.readFileSync(path.join(PROJECT_ROOT, '.github', 'workflows', 'verify-deploy-comment.yml'), 'utf8');
  assert.match(workflow, /previous_sha=\$\{scope\.previousDeployedSha \|\| ''\}/);
  assert.match(workflow, /scheduled_prod_at_head/);
  assert.match(workflow, /git rev-list --first-parent "\$\{PREVIOUS_SHA\}\.\.\$\{MERGE_SHA\}"/);
  assert.match(workflow, /"\$\{RANGE_BASE\}" "\$\{MERGE_SHA\}"/);
  assert.match(workflow, /for pr in \$\{PRS\}; do/);
  // deploy-scope must run before the PR lookup, since the lookup reads its range.
  assert.ok(workflow.indexOf('id: deploy-scope') < workflow.indexOf('id: find-pr'));
});

test('hourly deploy does not re-upload a commit an earlier hourly run already submitted', () => {
  const workflow = fs.readFileSync(path.join(PROJECT_ROOT, '.github', 'workflows', 'deploy-railway.yml'), 'utf8');
  assert.match(workflow, /id: recent-submit\n\s+if: github\.event_name == 'schedule'\n\s+continue-on-error: true/);
  assert.match(workflow, /DEPLOY_SCOPE_RECENT_SUBMIT_SHA='\$\{\{ steps\.recent-submit\.outputs\.sha \}\}'/);
  assert.match(workflow, /  deploy:\n    runs-on: ubuntu-latest\n(?:    #.*\n)*    permissions:\n      contents: read\n      actions: read\n/);
});

function extractStepRun(workflow, stepId) {
  const at = workflow.indexOf(`id: ${stepId}\n`);
  assert.ok(at >= 0, `step ${stepId}`);
  const runAt = workflow.indexOf('run: |\n', at);
  const lines = workflow.slice(runAt + 'run: |\n'.length).split('\n');
  const body = [];
  for (const line of lines) {
    if (line.trim() !== '' && !line.startsWith('          ')) break;
    body.push(line.slice(10));
  }
  return body.join('\n');
}

function isoAgo(hours) {
  return new Date(Date.now() - hours * 3600 * 1000).toISOString().replace(/\.\d+Z$/, 'Z');
}

// runs: [{ id, conclusion, deployStep: { conclusion, completedHoursAgo } }]
function runRecentSubmitLookup({ runs = [], apiFails = false }) {
  const workflow = fs.readFileSync(path.join(PROJECT_ROOT, '.github', 'workflows', 'deploy-railway.yml'), 'utf8');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'thumbgate-recent-submit-'));
  try {
    const binDir = path.join(dir, 'bin');
    const fixtures = path.join(dir, 'fixtures');
    fs.mkdirSync(binDir);
    fs.mkdirSync(fixtures);
    fs.writeFileSync(path.join(fixtures, 'runs.json'), JSON.stringify({
      workflow_runs: runs.map((r) => ({ id: r.id, conclusion: r.conclusion })),
    }));
    for (const r of runs) {
      const step = r.deployStep;
      fs.writeFileSync(path.join(fixtures, `jobs-${r.id}.json`), JSON.stringify({
        jobs: [{ steps: [
          { name: 'Checkout', conclusion: 'success', completed_at: isoAgo(3.9) },
          ...(step ? [{ name: 'Deploy to Railway', conclusion: step.conclusion, completed_at: isoAgo(step.completedHoursAgo) }] : []),
        ] }],
      }));
    }
    // Stand-in for the gh CLI: applies the workflow's own --jq filter to fixture API responses with real jq.
    fs.writeFileSync(path.join(binDir, 'gh'), [
      '#!/usr/bin/env bash',
      'if [ "$FAKE_GH_FAIL" = "1" ]; then echo "HTTP 502" >&2; exit 1; fi',
      'url="$2"; filter=""',
      'while [ $# -gt 0 ]; do if [ "$1" = "--jq" ]; then filter="$2"; fi; shift; done',
      'case "$url" in',
      '  *"/runs?"*) file="$FAKE_FIXTURES/runs.json" ;;',
      '  */runs/*/jobs) id="${url%/jobs}"; id="${id##*/}"; file="$FAKE_FIXTURES/jobs-$id.json" ;;',
      '  *) exit 1 ;;',
      'esac',
      'jq -r "$filter" "$file"',
      '',
    ].join('\n'), { mode: 0o755 });
    const scriptPath = path.join(dir, 'step.sh');
    fs.writeFileSync(scriptPath, extractStepRun(workflow, 'recent-submit'));
    const outputPath = path.join(dir, 'out.txt');
    fs.writeFileSync(outputPath, '');
    execFileSync('bash', ['-e', scriptPath], {
      env: {
        ...process.env,
        PATH: `${binDir}${path.delimiter}${process.env.PATH}`,
        GITHUB_OUTPUT: outputPath,
        GITHUB_REPOSITORY: 'owner/repo',
        GITHUB_SHA: 'a'.repeat(40),
        GITHUB_RUN_ID: '999',
        FAKE_FIXTURES: fixtures,
        FAKE_GH_FAIL: apiFails ? '1' : '0',
      },
      stdio: 'pipe',
    });
    const match = fs.readFileSync(outputPath, 'utf8').match(/^sha=(.*)$/m);
    assert.ok(match, 'step writes a sha= output');
    return match[1];
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('recent-submit lookup returns HEAD only for a successful run that uploaded in the last 3 hours', () => {
  const HEAD = 'a'.repeat(40);
  const uploaded = (completedHoursAgo) => ({ conclusion: 'success', completedHoursAgo });
  assert.equal(runRecentSubmitLookup({ runs: [{ id: 101, conclusion: 'success', deployStep: uploaded(1) }] }), HEAD, 'recent upload');
  assert.equal(
    runRecentSubmitLookup({ runs: [{ id: 101, conclusion: 'success', deployStep: uploaded(2.9) }] }),
    HEAD,
    'run started over 3h ago but uploaded inside the window',
  );
  assert.equal(runRecentSubmitLookup({ runs: [{ id: 101, conclusion: 'success', deployStep: uploaded(3.2) }] }), '', 'upload older than 3h');
  assert.equal(runRecentSubmitLookup({ runs: [{ id: 101, conclusion: 'failure', deployStep: uploaded(1) }] }), '', 'failed run does not count');
  assert.equal(
    runRecentSubmitLookup({ runs: [{ id: 101, conclusion: 'success', deployStep: { conclusion: 'skipped', completedHoursAgo: 1 } }] }),
    '',
    'run that skipped the upload',
  );
  assert.equal(runRecentSubmitLookup({ runs: [{ id: 101, conclusion: 'success' }] }), '', 'run with no upload step');
  assert.equal(runRecentSubmitLookup({ runs: [{ id: 999, conclusion: 'success', deployStep: uploaded(1) }] }), '', 'the current run is ignored');
  assert.equal(runRecentSubmitLookup({ runs: [] }), '', 'no earlier run');
  assert.equal(runRecentSubmitLookup({ runs: [{ id: 101, conclusion: 'success', deployStep: uploaded(1) }], apiFails: true }), '', 'API failure means upload again');
});

test('deploy receipt stays quiet when an earlier hourly run already queued HEAD', () => {
  const workflow = fs.readFileSync(path.join(PROJECT_ROOT, '.github', 'workflows', 'verify-deploy-comment.yml'), 'utf8');
  const at = workflow.indexOf('"${SCOPE_REASON}" = "scheduled_head_already_submitted"');
  assert.ok(at > 0, 'pending-deploy reason handled');
  const branch = workflow.slice(at, workflow.indexOf('fi\n', at));
  assert.match(branch, /echo "pr=" >> "\$GITHUB_OUTPUT"/);
  assert.match(branch, /exit 0/);
});

test('ship gate does not dispatch a Railway deploy per merge', () => {
  const shipGate = fs.readFileSync(path.join(PROJECT_ROOT, '.github', 'workflows', 'ship-gate.yml'), 'utf8');
  assert.doesNotMatch(shipGate, /gh workflow run deploy-railway\.yml/);
});

test('deploy-scope script decides from the actual push range and writes reusable evidence', () => {
  const docsOnly = runDeployScopeFixture('docs/release-note.md');
  assert.equal(docsOnly.shouldDeploy, false);
  assert.equal(docsOnly.scopeReason, 'non_runtime_changes');
  assert.deepEqual(docsOnly.changedFiles, ['docs/release-note.md']);

  const runtimeChange = runDeployScopeFixture('src/runtime-change.js');
  assert.equal(runtimeChange.shouldDeploy, true);
  assert.equal(runtimeChange.scopeReason, 'deployable_changes');
  assert.deepEqual(runtimeChange.changedFiles, ['src/runtime-change.js']);

  const rootPackageLockChange = runDeployScopeFixture('package-lock.json');
  assert.equal(rootPackageLockChange.shouldDeploy, true);
  assert.equal(rootPackageLockChange.scopeReason, 'deployable_changes');
  assert.deepEqual(rootPackageLockChange.changedFiles, ['package-lock.json']);

  const workerPackageLockChange = runDeployScopeFixture('workers/package-lock.json');
  assert.equal(workerPackageLockChange.shouldDeploy, false);
  assert.equal(workerPackageLockChange.scopeReason, 'non_runtime_changes');
  assert.deepEqual(workerPackageLockChange.changedFiles, ['workers/package-lock.json']);

  const workerRuntimeChange = runDeployScopeFixture('workers/src/index.ts');
  assert.equal(workerRuntimeChange.shouldDeploy, false);
  assert.equal(workerRuntimeChange.scopeReason, 'non_runtime_changes');
  assert.deepEqual(workerRuntimeChange.changedFiles, ['workers/src/index.ts']);

  // A manual run without urgent=true and a reason is held: routine work ships in the daily deploy.
  const manualDeploy = runDeployScopeFixture('docs/manual-note.md', 'workflow_dispatch');
  assert.equal(manualDeploy.shouldDeploy, false);
  assert.equal(manualDeploy.scopeReason, 'dispatch_not_urgent');
  assert.equal(manualDeploy.dispatchUrgent, false);
  assert.equal(manualDeploy.dispatchReason, null);

  const unreachableBefore = runDeployScopeFixture(
    'docs/unreachable-note.md',
    'push',
    '0000000000000000000000000000000000000001'
  );
  assert.equal(unreachableBefore.shouldDeploy, true);
  assert.equal(unreachableBefore.scopeReason, 'before_sha_unreachable');
});

test('Deploy verification comment does not require a build SHA change for non-runtime merges', () => {
  const workflow = fs.readFileSync(path.join(PROJECT_ROOT, '.github', 'workflows', 'verify-deploy-comment.yml'), 'utf8');

  assert.match(workflow, /name: Detect whether Railway deploy was required/);
  assert.match(workflow, /id: deploy-scope/);
  assert.match(workflow, /gh run download "\$\{\{\s*github\.event\.workflow_run\.id\s*\}\}" --name deploy-scope --dir deploy-scope/);
  assert.match(workflow, /artifact_missing_conservative_verify/);
  assert.match(workflow, /scope\.shouldDeploy === false/);
  assert.match(workflow, /deploy_required=\$\{scope\.shouldDeploy === false \? 'false' : 'true'\}/);
  assert.match(workflow, /name: Capture current production health for skipped deploys/);
  assert.match(workflow, /build_match=not_required/);
  assert.match(
    workflow,
    /name: Wait for Railway to settle the new build\n\s+if: steps\.find-pr\.outputs\.pr != '' && steps\.deploy-scope\.outputs\.deploy_required == 'true'/,
  );
  assert.match(workflow, /Deploy not required for non-runtime merge/);
  assert.match(workflow, /Railway deploy required:/);
  assert.match(workflow, /Public-route probes/);
  assert.doesNotMatch(workflow, /DEPLOYABLE_PATTERN='/);
  assert.doesNotMatch(workflow, /git diff --name-only "\$\{MERGE_SHA\}~1" "\$\{MERGE_SHA\}"/);
});

test('Deploy verification reports authoritative failures and route-only checks cannot overclaim readiness', () => {
  const authoritative = fs.readFileSync(path.join(PROJECT_ROOT, '.github', 'workflows', 'verify-deploy-comment.yml'), 'utf8');
  const routeOnly = fs.readFileSync(path.join(PROJECT_ROOT, '.github', 'workflows', 'deploy-verify.yml'), 'utf8');
  const permissionsStart = authoritative.indexOf('\npermissions:\n');
  const permissionsEnd = authoritative.indexOf('\n\nconcurrency:', permissionsStart);

  assert.match(authoritative, /comment-authoritative-failure:/);
  assert.match(authoritative, /if: github\.event\.workflow_run\.conclusion != 'success'/);
  assert.ok(permissionsStart >= 0 && permissionsEnd > permissionsStart, 'top-level permissions block must exist');
  const permissionsBlock = authoritative.slice(permissionsStart, permissionsEnd);
  assert.match(permissionsBlock, /\n  issues: write(?:\n|$)/);
  assert.match(authoritative, /Railway deployment or revenue readiness failed/);
  assert.match(authoritative, /The build may or may not have been promoted/);
  assert.match(authoritative, /run\.html_url/);
  assert.match(authoritative, /verify-and-comment:\n\s+if: github\.event\.workflow_run\.conclusion == 'success'/);

  assert.match(routeOnly, /Production public-route checks passed/);
  assert.match(routeOnly, /route-only check does not override the authoritative `Deploy to Railway` workflow/);
  assert.doesNotMatch(routeOnly, /Production deploy verified/);
});

test('Deploy verification fails closed on authenticated production search and export', () => {
  const workflow = fs.readFileSync(path.join(PROJECT_ROOT, '.github', 'workflows', 'deploy-verify.yml'), 'utf8');

  assert.match(workflow, /name: Verify authenticated production search and export/);
  assert.match(workflow, /THUMBGATE_API_KEY:\s*\$\{\{ secrets\.THUMBGATE_API_KEY \}\}/);
  assert.match(workflow, /node scripts\/prove-production-authenticated\.js/);
  assert.match(workflow, /--expected-version="\$\{EXPECTED_VERSION\}"/);
  assert.match(workflow, /--expected-sha="\$\{\{ steps\.health\.outputs\.build_sha \}\}"/);
  assert.match(workflow, /merge-base --is-ancestor "\$TARGET_SHA" "\$served"/);
  assert.match(workflow, /--max-attempts=6/);
  assert.match(workflow, /--retry-delay-ms=10000/);
  // Production deploys hourly, so a pushed commit is not live yet: verification runs after the deploy, not on push.
  assert.match(workflow, /workflow_run:\n\s+workflows: \["Deploy to Railway"\]/);
  assert.doesNotMatch(workflow, /\n  push:/);
  assert.match(workflow, /--name deploy-scope/);
  assert.match(workflow, /needs\.scope\.outputs\.required == 'true'/);
  assert.match(workflow, /TARGET_SHA: \$\{\{ github\.event\.workflow_run\.head_sha \|\| github\.sha \}\}/);
});

// thumbgate.ai and thumbgate-production.up.railway.app are different Railway deployments that rebuild at
// different times (seen 2026-11-11). Release checks must read the host customers use.
test('release checks verify the customer-facing host, thumbgate.ai', () => {
  const oldHost = 'thumbgate-production.up.railway.app';
  const workflow = fs.readFileSync(path.join(PROJECT_ROOT, '.github', 'workflows', 'deploy-verify.yml'), 'utf8');
  const gate = fs.readFileSync(path.join(PROJECT_ROOT, 'CLAUDE.md'), 'utf8');
  const marketing = fs.readFileSync(path.join(PROJECT_ROOT, 'scripts', 'verify-marketing-pages-deployed.js'), 'utf8');
  assert.match(workflow, /PROD_URL: https:\/\/thumbgate\.ai\b/);
  assert.ok(!workflow.includes(oldHost));
  assert.match(gate, /PROD_URL\s+= https:\/\/thumbgate\.ai\b/);
  assert.ok(!marketing.includes(oldHost));
});

test('Deploy verification workflow keeps embedded heredoc scripts valid YAML', () => {
  const workflow = fs.readFileSync(path.join(PROJECT_ROOT, '.github', 'workflows', 'verify-deploy-comment.yml'), 'utf8');
  const lines = workflow.split('\n');
  const startIndex = lines.findIndex((line) => line.includes("node - <<'NODE' >> \"$GITHUB_OUTPUT\""));
  const endIndex = lines.findIndex((line, index) => index > startIndex && line.trim() === 'NODE');

  assert.notEqual(startIndex, -1, 'expected deploy-scope heredoc start');
  assert.notEqual(endIndex, -1, 'expected deploy-scope heredoc terminator');

  for (const [offset, line] of lines.slice(startIndex + 1, endIndex + 1).entries()) {
    if (!line.trim()) continue;
    assert.match(
      line,
      /^\s{10,}\S/,
      `heredoc line ${startIndex + offset + 2} must stay indented inside the YAML block`
    );
  }
  assert.doesNotMatch(workflow, /^const fs = require\('fs'\);$/m);
});

test('Deploy to Railway workflow stamps runtime deployment env metadata before health verification', () => {
  const workflow = fs.readFileSync(path.join(PROJECT_ROOT, '.github', 'workflows', 'deploy-railway.yml'), 'utf8');

  assert.match(workflow, /THUMBGATE_BUILD_SHA="\$GITHUB_SHA"/);
  assert.match(workflow, /THUMBGATE_BUILD_GENERATED_AT="\$\(date -u \+'\%Y-\%m-\%dT\%H:\%M:\%SZ'\)"/);
  assert.match(workflow, /LIVE_SHA=\$\(node -e "const fs = require\('fs'\); const data = JSON\.parse/);
});

test('Publish to NPM tag step survives a plugin workflow creating the same tag first (1.75.1)', () => {
  const workflow = fs.readFileSync(path.join(PROJECT_ROOT, '.github', 'workflows', 'publish-npm.yml'), 'utf8');
  const step = workflow.split('- name: Create release tag')[1].split('- name:')[0];
  const script = step.split('run: |')[1].split('\n').map((line) => line.replace(/^ {10}/, '')).join('\n');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tag-step-'));
  // Fake git: `push` always loses the race; `ls-remote` answers from PEELED (annotated ^{}) / DIRECT (lightweight).
  fs.writeFileSync(path.join(dir, 'git'), [
    '#!/bin/bash',
    'case "$1" in',
    '  push) exit 1 ;;',
    '  rev-parse) [ -n "$LOCAL" ] && echo "$LOCAL"; exit 0 ;;',
    '  tag) [ -n "$LOCAL" ] && exit 128; exit 0 ;;',
    '  ls-remote) if [[ "$3" == *"^{}" ]]; then [ -n "$PEELED" ] && printf "%s\\t%s\\n" "$PEELED" "$3"; else [ -n "$DIRECT" ] && printf "%s\\t%s\\n" "$DIRECT" "$3"; fi; exit 0 ;;',
    '  *) exit 0 ;;',
    'esac',
  ].join('\n'), { mode: 0o755 });
  const run = (extra) => {
    try {
      execFileSync('bash', ['-e', '-c', script], {
        env: { PATH: `${dir}:${process.env.PATH}`, VERSION: '9.9.9', GITHUB_SHA: 'a'.repeat(40), PEELED: '', DIRECT: '', LOCAL: '', ...extra },
        stdio: 'pipe',
      });
      return 0;
    } catch (err) { return err.status; }
  };
  try {
    assert.equal(run({ PEELED: 'a'.repeat(40), DIRECT: 'f'.repeat(40) }), 0, 'annotated tag on this commit');
    assert.equal(run({ DIRECT: 'a'.repeat(40) }), 0, 'lightweight tag on this commit');
    assert.notEqual(run({ PEELED: 'b'.repeat(40), DIRECT: 'f'.repeat(40) }), 0, 'annotated tag on another commit');
    assert.notEqual(run({ DIRECT: 'b'.repeat(40) }), 0, 'lightweight tag on another commit');
    assert.notEqual(run({}), 0, 'push failed and no tag found');
    // fetch-depth: 0 already fetched the tag another workflow made (1.101.1 died on `git tag` exit 128).
    assert.equal(run({ LOCAL: 'a'.repeat(40), DIRECT: 'a'.repeat(40) }), 0, 'local tag already on this commit');
    assert.notEqual(run({ LOCAL: 'b'.repeat(40), DIRECT: 'b'.repeat(40) }), 0, 'local tag on another commit');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Publish to NPM workflow uses the tested publish-decision guardrail', () => {
  const workflow = fs.readFileSync(path.join(PROJECT_ROOT, '.github', 'workflows', 'publish-npm.yml'), 'utf8');

  assert.match(workflow, /name:\s*Publish to NPM/);
  assert.match(workflow, /concurrency:/);
  assert.match(workflow, /group:\s*publish-npm-thumbgate/);
  assert.match(workflow, /cancel-in-progress:\s*false/);
  assert.match(workflow, /permissions:\s+contents:\s+read\s+id-token:\s+write/s);
  assert.match(workflow, /Stage once via OIDC/);
  assert.doesNotMatch(workflow, /NPM_TOKEN|token_fallback/);
  assert.match(workflow, /node-version:\s*'24\.x'/);
  assert.match(workflow, /timeout-minutes:\s*25/);
  assert.match(workflow, /package-manager-cache:\s*false/);
  assert.doesNotMatch(workflow, /cache:\s*'npm'/);
  assert.match(workflow, /Require npm CLI for OIDC trusted publishing/);
  assert.match(workflow, /npm-stage-receipt\.js preflight/);
  assert.match(workflow, /node scripts\/npm-oidc-cli-floor\.js --version=/);
  assert.match(workflow, /npm-stage-receipt\.js reserve/);
  assert.match(workflow, /npm-stage-receipt\.js stage/);
  assert.match(workflow, /THUMBGATE_NPM_STAGING_ENABLED/);
  assert.match(workflow, /name: Run release safety checks/);
  assert.match(workflow, /node scripts\/sync-version\.js --check/);
  assert.match(workflow, /npm run test:deployment/);
  assert.match(workflow, /npm run test:postinstall/);
  assert.match(workflow, /npm run prove:runtime/);
  assert.match(workflow, /name: Audit npm package boundary/);
  assert.match(workflow, /npm pack --dry-run/);
  assert.match(workflow, /name: Verify published npm commit identity/);
  assert.match(workflow, /node scripts\/verify-npm-githead\.js/);
  assert.match(workflow, /--expected-sha="\$\{SOURCE_SHA\}"/);
  assert.doesNotMatch(workflow, /run:\s*npm test/);
  assert.match(workflow, /name: Plan publish action/);
  assert.match(workflow, /run: node scripts\/publish-decision\.js/);
  assert.match(workflow, /CURRENT_BRANCH:\s*\$\{\{\s*github\.ref_name\s*\}\}/);
  assert.match(workflow, /DEFAULT_BRANCH:\s*main/);
  assert.match(workflow, /steps\.plan\.outputs\.skip_publish == 'true'/);
  assert.match(workflow, /steps\.plan\.outputs\.publish_npm == 'true'/);
  assert.match(workflow, /'package\.json'\s+'package-lock\.json'\s+'server\.json'/);
  assert.match(workflow, /'adapters\/\*\*'\s+'plugins\/\*\*'/);
  assert.match(workflow, /PENDING_CHANGESETS=\$\(git diff --name-only "\$LAST_TAG"\.\.HEAD -- '\.changeset\/\*\.md'/);
  assert.match(workflow, /grep -v '\^\.changeset\/README\.md\$'/);
  // The pending-changeset exemption must be bounded. It used to excuse a publish no-op forever,
  // which let PR #2807's security fix sit unshipped while this workflow reported success
  // (2026-07-09). The decision now lives in the unit-tested scripts/release-window.js.
  assert.match(workflow, /node scripts\/release-window\.js/);
  assert.match(workflow, /MAX_UNRELEASED_DAYS="\$\{MAX_UNRELEASED_DAYS:-7\}"/);
  assert.match(workflow, /LAST_TAG_TIMESTAMP="\$\(git log -1 --format=%ct "\$LAST_TAG"\)"/);
  assert.doesNotMatch(
    workflow,
    /Treating this no-op as release-audited until the next versioned publish lands\./,
    'the unbounded exemption must not return',
  );
  assert.match(workflow, /NPM_TAG:\s*\$\{\{\s*needs\.build\.outputs\.tag\s*\}\}/);
  assert.doesNotMatch(workflow, /npm publish --/);
  assert.match(workflow, /unset NODE_AUTH_TOKEN/);
  assert.match(workflow, /--install-attempts 12 --install-delay-ms 10000/);
});

test('CODEOWNERS explicitly covers release-critical governance surfaces', () => {
  const codeowners = fs.readFileSync(path.join(PROJECT_ROOT, '.github', 'CODEOWNERS'), 'utf8');

  assert.match(codeowners, /^\/\.github\/workflows\/\* @IgorGanapolsky$/m);
  assert.match(codeowners, /^\/package\.json @IgorGanapolsky$/m);
  assert.match(codeowners, /^\/server\.json @IgorGanapolsky$/m);
  assert.match(codeowners, /^\/adapters\/mcp\/server-stdio\.js @IgorGanapolsky$/m);
  assert.match(codeowners, /^\/src\/api\/server\.js @IgorGanapolsky$/m);
  assert.match(codeowners, /^\/scripts\/gates-engine\.js @IgorGanapolsky$/m);
  assert.match(codeowners, /^\/scripts\/tool-registry\.js @IgorGanapolsky$/m);
  assert.match(codeowners, /^\/scripts\/pr-manager\.js @IgorGanapolsky$/m);
  assert.match(codeowners, /^\/scripts\/publish-decision\.js @IgorGanapolsky$/m);
  assert.match(codeowners, /^\/config\/gates\/\*\* @IgorGanapolsky$/m);
  assert.match(codeowners, /^\/config\/mcp-allowlists\.json @IgorGanapolsky$/m);
});

test('CI workflow runs Tessl proof and uploads Tessl evidence artifacts', () => {
  const workflow = fs.readFileSync(path.join(PROJECT_ROOT, '.github', 'workflows', 'ci.yml'), 'utf8');

  assert.match(workflow, /npm run prove:tessl/);
  assert.match(workflow, /proof\/tessl-report\.json/);
  assert.match(workflow, /proof\/tessl-report\.md/);
});

test('CI workflow runs runtime proof and uploads runtime evidence artifacts', () => {
  const workflow = fs.readFileSync(path.join(PROJECT_ROOT, '.github', 'workflows', 'ci.yml'), 'utf8');

  assert.match(workflow, /npm run prove:runtime/);
  assert.match(workflow, /proof\/runtime-report\.json/);
  assert.match(workflow, /proof\/runtime-report\.md/);
});

test('CI workflow runs evolution proof and uploads evolution evidence artifacts', () => {
  const workflow = fs.readFileSync(path.join(PROJECT_ROOT, '.github', 'workflows', 'ci.yml'), 'utf8');

  assert.match(workflow, /npm run prove:evolution/);
  assert.match(workflow, /proof\/evolution-report\.json/);
  assert.match(workflow, /proof\/evolution-report\.md/);
});

test('CI workflow treats GitHub About sync as best-effort but still verifies the live About state', () => {
  const workflow = fs.readFileSync(path.join(PROJECT_ROOT, '.github', 'workflows', 'ci.yml'), 'utf8');

  assert.match(workflow, /name: Sync GitHub About metadata on main[\s\S]*?continue-on-error:\s*true[\s\S]*?GITHUB_TOKEN:\s*\$\{\{\s*secrets\.GH_PAT\s*\}\}[\s\S]*?THUMBGATE_GITHUB_ABOUT_VERIFY_ATTEMPTS:\s*6[\s\S]*?THUMBGATE_GITHUB_ABOUT_VERIFY_DELAY_MS:\s*5000[\s\S]*?npm run github:about:sync/);
  assert.match(workflow, /name: Verify live GitHub About congruence on main[\s\S]*?GITHUB_TOKEN:\s*\$\{\{\s*github\.token\s*\}\}[\s\S]*?THUMBGATE_GITHUB_ABOUT_VERIFY_ATTEMPTS:\s*6[\s\S]*?THUMBGATE_GITHUB_ABOUT_VERIFY_DELAY_MS:\s*5000[\s\S]*?run:\s*npm run test:congruence:live/);
  assert.doesNotMatch(workflow, /name: Verify live GitHub About congruence on main[\s\S]*?GITHUB_TOKEN:\s*\$\{\{\s*secrets\.GH_PAT\s*\}\}/);
});

test('CI workflow runs on PRs and merges to main and cancels stale non-main runs', () => {
  const workflow = fs.readFileSync(path.join(PROJECT_ROOT, '.github', 'workflows', 'ci.yml'), 'utf8');

  assert.match(workflow, /permissions:\s+contents:\s+read\s+pull-requests:\s+read/s);
  // Full suite on every PR to main, every merge to main, v* tags and by hand.
  assert.match(workflow, /^\s{2}pull_request:\s+branches:\s*\[main\]/m);
  assert.match(workflow, /push:\s+branches:\s*\[main\]\s+tags:\s*\['v\*'\]\s+workflow_dispatch:/);
  assert.doesNotMatch(workflow, /merge_group:/);
  assert.match(workflow, /group:\s*ci-\$\{\{\s*github\.workflow\s*\}\}-\$\{\{\s*github\.event\.pull_request\.number \|\| \(github\.ref == 'refs\/heads\/main' && github\.sha\) \|\| github\.ref\s*\}\}/);
  assert.match(workflow, /^  test:\n(?:    #.*\n)*    name: CI full suite$/m);
  assert.match(workflow, /cancel-in-progress:\s*\$\{\{\s*github\.ref != 'refs\/heads\/main'\s*\}\}/);
  assert.match(workflow, /name: Check operational integrity[\s\S]*?GH_TOKEN:\s*\$\{\{\s*github\.token\s*\}\}[\s\S]*?npm run ops:integrity:ci/);
  assert.match(workflow, /name: Check branch protection congruence[\s\S]*?if:\s*github\.event_name != 'pull_request' \|\| github\.event\.pull_request\.user\.login != 'dependabot\[bot\]'[\s\S]*?GH_TOKEN:\s*\$\{\{\s*github\.event_name != 'pull_request' && secrets\.GH_PAT \|\| github\.token\s*\}\}[\s\S]*?npm run branch-protection:check/);
  assert.match(workflow, /name: Check repository ruleset congruence[\s\S]*?npm run rulesets:check/);
});

test('CI runs the sharded suite and coverage lanes in parallel and the required check waits for the suite, shards and lcov, not coverage', () => {
  const workflow = fs.readFileSync(path.join(PROJECT_ROOT, '.github', 'workflows', 'ci.yml'), 'utf8');

  // Coverage re-runs every test file (about 17 minutes). It runs as its own job so the two lanes
  // overlap, and "CI full suite" (the required check) does not wait for it (Igor, 2026-12-24).
  assert.match(workflow, /^  suite:\n(?:    #.*\n)*    name: CI suite \(tests, proofs, evals\)$/m);
  assert.match(workflow, /^  coverage:\n    name: CI coverage lane$/m);
  assert.match(workflow, /^  coverage:\n    name: CI coverage lane\n(?:    #.*\n)*    if: github\.event_name != 'pull_request'$/m);
  assert.match(workflow, /^  test:\n(?:    #.*\n)*    name: CI full suite\n    runs-on: ubuntu-latest\n    needs: \[suite, suite-shards, lcov\]/m);
  assert.match(workflow, /SUITE_RESULT: \$\{\{ needs\.suite\.result \}\}[\s\S]*?SHARDS_RESULT: \$\{\{ needs\.suite-shards\.result \}\}[\s\S]*?LCOV_RESULT: \$\{\{ needs\.lcov\.result \}\}/);
  assert.doesNotMatch(workflow, /COVERAGE_RESULT/, 'the coverage lane must not hold the required check');
  assert.match(workflow, /\[ "\$\{SUITE_RESULT\}" = "success" \] && \[ "\$\{SHARDS_RESULT\}" = "success" \] && \[ "\$\{LCOV_RESULT\}" = "success" \]/);
  // The npm test chain runs as 3 shards (1 in `suite`, 2 and 3 in `suite-shards`), 3 in total, never fewer.
  assert.match(workflow, /run: node scripts\/ci-test-shards\.js run --shard 1 --of 3/);
  assert.match(workflow, /run: node scripts\/ci-test-shards\.js run --shard \$\{\{ matrix\.shard \}\} --of 3/);
  assert.match(workflow, /shard: \[2, 3\]/);
  // Coverage must not also sit inside the suite job, or the lanes would run it twice.
  const suiteJob = workflow.slice(workflow.indexOf('\n  suite:'), workflow.indexOf('\n  coverage:'));
  assert.doesNotMatch(suiteJob, /npm run test:coverage/);
});

test('CI workflow gives the full suite enough runtime budget', () => {
  const workflow = fs.readFileSync(path.join(PROJECT_ROOT, '.github', 'workflows', 'ci.yml'), 'utf8');
  const timeoutMatch = workflow.match(/timeout-minutes:\s*(\d+)/);

  assert.ok(timeoutMatch, 'CI workflow must declare a timeout budget');
  assert.ok(Number(timeoutMatch[1]) >= 45, 'CI timeout must leave enough room for the full suite');
});

test('CI workflow runs budget status and coverage checks before proof lanes', () => {
  const workflow = fs.readFileSync(path.join(PROJECT_ROOT, '.github', 'workflows', 'ci.yml'), 'utf8');

  assert.match(workflow, /Run budget status gate/);
  assert.match(workflow, /npm run budget:status/);
  assert.match(workflow, /Run coverage/);
  assert.match(workflow, /npm run test:coverage/);
});

test('CI workflow runs the full suite on every PR, with no focused scope modes', () => {
  const workflow = fs.readFileSync(path.join(PROJECT_ROOT, '.github', 'workflows', 'ci.yml'), 'utf8');

  // Focused web/deps modes skipped npm test and the regression gates on PRs,
  // so their failures could first show up on main.
  assert.doesNotMatch(workflow, /ci-scope|Run focused (web|deps)/);
  assert.match(workflow, /name:\s*Run tests\n(?:\s*#.*\n)*\s*env:[\s\S]*?run:\s*node scripts\/ci-test-shards\.js run --shard 1 --of 3/);
  assert.match(workflow, /name:\s*Verify holdout verdicts \(regression gate\)\n(?:\s*#.*\n)*\s*run:\s*npm run eval:holdout:verify/);
  // Coverage runs on PRs too.
  assert.match(workflow, /name:\s*Run coverage\n(?:\s*#.*\n)*\s*env:/);
});

test('CI workflow syncs GitHub About only from the newest main commit', () => {
  const workflow = fs.readFileSync(path.join(PROJECT_ROOT, '.github', 'workflows', 'ci.yml'), 'utf8');

  assert.match(workflow, /id:\s*main-head[\s\S]*?git ls-remote origin refs\/heads\/main[\s\S]*?latest=/);
  assert.match(workflow, /name: Sync GitHub About metadata on main\n\s*if:[^\n]*steps\.main-head\.outputs\.latest == 'true'/);
  assert.match(workflow, /name: Verify live GitHub About congruence on main\n\s*if:[^\n]*steps\.main-head\.outputs\.latest == 'true'/);
});

test('CI main-head step reports latest=true only when origin main is this commit', () => {
  const workflow = fs.readFileSync(path.join(PROJECT_ROOT, '.github', 'workflows', 'ci.yml'), 'utf8');
  const step = workflow.match(/id:\s*main-head[\s\S]*?run: \|\n((?: {10}.*\n)+)/);
  assert.ok(step, 'main-head step must have a run block');
  const script = step[1].replace(/^ {10}/gm, '');
  const os = require('node:os');
  const { execFileSync } = require('node:child_process');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ci-main-head-'));
  try {
    const head = 'a'.repeat(40);
    const fakeGit = path.join(dir, 'git');
    fs.writeFileSync(fakeGit, '#!/bin/sh\nprintf "%s\\trefs/heads/main\\n" "$FAKE_REMOTE_SHA"\n', { mode: 0o755 });
    const run = (remoteSha) => {
      const out = path.join(dir, `out-${remoteSha.slice(0, 1)}`);
      fs.writeFileSync(out, '');
      execFileSync('bash', ['-c', script], {
        env: { PATH: `${dir}:${process.env.PATH}`, GITHUB_SHA: head, GITHUB_OUTPUT: out, FAKE_REMOTE_SHA: remoteSha },
      });
      return fs.readFileSync(out, 'utf8').trim();
    };
    assert.equal(run(head), 'latest=true');
    assert.equal(run('b'.repeat(40)), 'latest=false');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('CI pull_request runs get no repository secrets', () => {
  const workflow = fs.readFileSync(path.join(PROJECT_ROOT, '.github', 'workflows', 'ci.yml'), 'utf8');
  // PR runs execute the branch's own code; a secret reference must be gated off
  // for pull_request or sit in a step that runs only on a push to main.
  const lines = workflow.split('\n');
  const refs = lines.map((line, i) => ({ line, i })).filter(({ line }) => /secrets\./.test(line));
  assert.ok(refs.length > 0);
  for (const { line, i } of refs) {
    if (/github\.event_name != 'pull_request' && secrets\.[A-Z_]+ \|\| /.test(line)) continue;
    const stepStart = lines.slice(0, i).map((l, j) => j).filter((j) => /^\s*- name:/.test(lines[j])).pop();
    const stepIf = lines.slice(stepStart, i).find((l) => /^\s*if:/.test(l)) || '';
    assert.match(stepIf, /github\.event_name == 'push' && github\.ref == 'refs\/heads\/main'/, `ungated secret on line ${i + 1}: ${line.trim()}`);
  }
});

test('CodeQL workflow supports merge queue and cancels stale non-main runs', () => {
  const workflow = fs.readFileSync(path.join(PROJECT_ROOT, '.github', 'workflows', 'codeql.yml'), 'utf8');

  // Direct-push policy (2026-11-18): tag/dispatch plus the weekly scan; no PR or push-to-main runs.
  assert.match(workflow, /push:\s+tags:\s*\['v\*'\]/);
  assert.match(workflow, /schedule:/);
  assert.match(workflow, /workflow_dispatch:/);
  assert.doesNotMatch(workflow, /merge_group:|^\s{2}pull_request:/m);
  assert.match(workflow, /group:\s*codeql-\$\{\{\s*github\.workflow\s*\}\}-\$\{\{\s*github\.event\.pull_request\.number \|\| github\.ref\s*\}\}/);
  assert.match(workflow, /cancel-in-progress:\s*\$\{\{\s*github\.ref != 'refs\/heads\/main'\s*\}\}/);
});

test('SonarCloud workflow gates PRs and keeps main refresh non-blocking', () => {
  const workflow = fs.readFileSync(path.join(PROJECT_ROOT, '.github', 'workflows', 'sonarcloud.yml'), 'utf8');

  assert.match(workflow, /^name:\s*SonarCloud/m);
  // Direct-push policy (2026-11-18): SonarCloud runs on a v* tag or by hand only.
  assert.match(workflow, /push:\s+tags:\s*\['v\*'\]\s+workflow_dispatch:/);
  assert.doesNotMatch(workflow, /merge_group:|^\s{2}pull_request:/m);
  assert.match(workflow, /group:\s*sonarcloud-\$\{\{\s*github\.workflow\s*\}\}-\$\{\{\s*github\.event\.pull_request\.number \|\| github\.ref\s*\}\}/);
  assert.match(workflow, /cancel-in-progress:\s*\$\{\{\s*github\.ref != 'refs\/heads\/main'\s*\}\}/);
  assert.match(workflow, /name:\s*SonarCloud Code Analysis\s*\n\s*runs-on:/);
  assert.match(workflow, /fetch-depth:\s*0/);
  assert.match(workflow, /name:\s*Skip SonarCloud scan for Dependabot PRs/);
  assert.match(workflow, /npm ci --onnxruntime-node-install-cuda=skip/);
  assert.match(workflow, /Generate LCOV coverage report[\s\S]*?NODE_V8_COVERAGE=\.coverage\/raw node scripts\/test-coverage\.js/);
  assert.match(workflow, /npx c8 report[\s\S]*?--reporter=lcov/);
  assert.match(workflow, /Generate Python coverage report[\s\S]*?python3 -m coverage xml -o coverage\/python-coverage\.xml/);
  assert.match(workflow, /Read package version[\s\S]*?require\("\.\/package\.json"\)\.version/);
  assert.match(workflow, /Build Sonar mainline analysis version[\s\S]*?sha\.\$SHORT_SHA/);
  assert.match(workflow, /Run SonarCloud scan \(default branch refresh\)[\s\S]*?github\.event_name == 'push' \|\| github\.event_name == 'workflow_dispatch'/);
  assert.match(workflow, /Run SonarCloud scan \(default branch refresh\)[\s\S]*?sonarqube-scan-action/);
  assert.match(workflow, /-Dsonar\.projectVersion=\$\{\{\s*steps\.sonar-mainline-version\.outputs\.value\s*\}\}/);
});

test('SonarCloud workflow polls quality gates only for PR and merge-queue scans', () => {
  const workflow = fs.readFileSync(path.join(PROJECT_ROOT, '.github', 'workflows', 'sonarcloud.yml'), 'utf8');
  const pullRequestScanStep = workflow.match(/- name: Run SonarCloud scan \(pull request \/ merge queue\)[\s\S]*?(?=\n\n      - name: Check SonarCloud quality gate)/);
  const qualityGateStep = workflow.match(/- name: Check SonarCloud quality gate[\s\S]*?(?=\n\n      - name: Run SonarCloud scan \(default branch refresh\))/);
  const defaultBranchStep = workflow.match(/- name: Run SonarCloud scan \(default branch refresh\)[\s\S]*$/);

  assert.ok(pullRequestScanStep, 'pull request scan step should exist');
  assert.ok(qualityGateStep, 'quality gate step should exist');
  assert.ok(defaultBranchStep, 'default branch refresh step should exist');
  assert.match(workflow, /github\.event\.pull_request\.user\.login == 'dependabot\[bot\]'/);
  assert.match(workflow, /SONAR_TOKEN:\s*\$\{\{\s*secrets\.SONAR_TOKEN\s*\}\}/);
  assert.match(pullRequestScanStep[0], /github\.event_name == 'pull_request' \|\| github\.event_name == 'merge_group'/);
  assert.match(pullRequestScanStep[0], /!\(github\.event_name == 'pull_request' && github\.event\.pull_request\.user\.login == 'dependabot\[bot\]'\)/);
  assert.match(pullRequestScanStep[0], /uses:\s*SonarSource\/sonarqube-scan-action@[0-9a-f]{40} # v[89]\.\d+\.\d+(?=\s|$)/);
  assert.match(pullRequestScanStep[0], /-Dsonar\.projectVersion=\$\{\{\s*steps\.package-version\.outputs\.version\s*\}\}/);
  assert.doesNotMatch(pullRequestScanStep[0], /qualitygate\.wait=true/);
  assert.match(qualityGateStep[0], /github\.event_name == 'pull_request' \|\| github\.event_name == 'merge_group'/);
  assert.match(qualityGateStep[0], /!\(github\.event_name == 'pull_request' && github\.event\.pull_request\.user\.login == 'dependabot\[bot\]'\)/);
  assert.match(
    qualityGateStep[0],
    /uses:\s*SonarSource\/sonarqube-quality-gate-action@7a5fffe8e523c40e0c740b6bc2712ab503e52efa # v1\.2\.1/,
  );

  assert.match(qualityGateStep[0], /pollingTimeoutSec:\s*600/);
  assert.match(defaultBranchStep[0], /uses:\s*SonarSource\/sonarqube-scan-action@[0-9a-f]{40} # v[89]\.\d+\.\d+(?=\s|$)/);
  assert.doesNotMatch(defaultBranchStep[0], /qualitygate\.wait=true/);
});

test('Claude Code Review workflow only cancels manual issue-comment review reruns', () => {
  const workflow = fs.readFileSync(path.join(PROJECT_ROOT, '.github', 'workflows', 'claude-code-review.yml'), 'utf8');

  assert.match(workflow, /concurrency:/);
  assert.match(workflow, /group:\s*claude-code-review-\$\{\{\s*github\.event_name\s*\}\}-\$\{\{\s*github\.event\.pull_request\.number \|\| github\.event\.issue\.number \|\| github\.ref\s*\}\}/);
  assert.match(workflow, /cancel-in-progress:\s*\$\{\{\s*github\.event_name == 'issue_comment'\s*\}\}/);
});

test('Deploy to Railway workflow serializes main deploys without cancelling in-flight deploys', () => {
  const workflow = fs.readFileSync(path.join(PROJECT_ROOT, '.github', 'workflows', 'deploy-railway.yml'), 'utf8');

  assert.match(workflow, /concurrency:/);
  // Scheduled runs and complete urgent dispatches share one queue; a manual run that will be held
  // gets a group of its own, so it can never replace a pending deploy.
  assert.match(workflow, /group: \$\{\{ \(github\.event_name == 'workflow_dispatch' && \(inputs\.urgent != true \|\| inputs\.reason == '' \|\| github\.ref != 'refs\/heads\/main'\)\) && format\('deploy-railway-held-\{0\}', github\.run_id\) \|\| 'deploy-railway' \}\}/);
  assert.match(workflow, /cancel-in-progress:\s*false/);
});

test('manual deploys need main, urgent=true and a reason, and never redeploy what production serves', () => {
  const urgent = runDeployScopeFixture('docs/a.md', 'workflow_dispatch', null, null, null, {
    DISPATCH_URGENT: 'true', DISPATCH_REASON: '  checkout is broken  ', DISPATCH_REF: 'refs/heads/main',
  });
  assert.equal(urgent.shouldDeploy, true);
  assert.equal(urgent.scopeReason, 'workflow_dispatch');
  assert.equal(urgent.dispatchUrgent, true);
  assert.equal(urgent.dispatchReason, 'checkout is broken');

  const blankReason = runDeployScopeFixture('docs/a.md', 'workflow_dispatch', null, null, null, {
    DISPATCH_URGENT: 'true', DISPATCH_REASON: ' \t ', DISPATCH_REF: 'refs/heads/main',
  });
  assert.equal(blankReason.shouldDeploy, false);
  assert.equal(blankReason.scopeReason, 'dispatch_not_urgent');

  const cleaned = runDeployScopeFixture('docs/a.md', 'workflow_dispatch', null, null, null, {
    DISPATCH_URGENT: 'true', DISPATCH_REASON: `fix 100%\n::error::fake\r${'é'.repeat(300)}`, DISPATCH_REF: 'refs/heads/main',
  });
  assert.equal(cleaned.shouldDeploy, true);
  assert.doesNotMatch(cleaned.dispatchReason, /[\r\n]/);
  assert.equal([...cleaned.dispatchReason].length, 200);
  assert.doesNotMatch(cleaned.dispatchReason, /\uFFFD/);
  assert.match(cleaned.dispatchReason, /^fix 100% ::error::fake /);

  const otherBranch = runDeployScopeFixture('docs/a.md', 'workflow_dispatch', null, null, null, {
    DISPATCH_URGENT: 'true', DISPATCH_REASON: 'hotfix', DISPATCH_REF: 'refs/heads/fix/branch',
  });
  assert.equal(otherBranch.shouldDeploy, false);
  assert.equal(otherBranch.scopeReason, 'dispatch_not_main');

  const atHead = runDeployScopeFixture('docs/a.md', 'workflow_dispatch', null, '__HEAD__', null, {
    DISPATCH_URGENT: 'true', DISPATCH_REASON: 'hotfix', DISPATCH_REF: 'refs/heads/main',
  });
  assert.equal(atHead.shouldDeploy, false);
  assert.equal(atHead.scopeReason, 'dispatch_prod_at_head');

  const scheduled = runDeployScopeFixture('src/x.js', 'schedule');
  assert.equal(scheduled.dispatchUrgent, false);
  assert.equal(scheduled.dispatchReason, null);
});

test('production deploys once a day and announces urgent manual deploys', () => {
  const workflow = fs.readFileSync(path.join(PROJECT_ROOT, '.github', 'workflows', 'deploy-railway.yml'), 'utf8');
  assert.match(workflow, /schedule:\n    - cron: '17 7 \* \* \*'\n/);
  assert.doesNotMatch(workflow, /cron: '17 \* \* \* \*'/);
  assert.match(workflow, /workflow_dispatch:\n    inputs:\n      urgent:[\s\S]*?type: boolean[\s\S]*?reason:[\s\S]*?type: string/);
  // Inputs reach the script only as data.
  assert.match(workflow, /id: deploy-scope\n        env:\n(?:.*\n)*?          DISPATCH_URGENT: \$\{\{ inputs\.urgent \}\}\n          DISPATCH_REASON: \$\{\{ inputs\.reason \}\}\n          DISPATCH_REF: \$\{\{ github\.ref \}\}/);
  const scopeRun = workflow.slice(workflow.indexOf('id: deploy-scope'), workflow.indexOf('Upload deploy scope evidence'));
  assert.doesNotMatch(scopeRun, /inputs\.reason \}\}'/);
  // An urgent dispatch upload counts for the night run's duplicate-upload check.
  assert.match(workflow, /deploy-railway\.yml\/runs\?head_sha=\$\{GITHUB_SHA\}/);
  assert.doesNotMatch(workflow, /runs\?event=schedule/);
  const announce = workflow.indexOf('- name: Announce urgent deploy');
  assert.ok(announce > workflow.indexOf('- name: Deploy to Railway'));
  assert.ok(announce < workflow.indexOf('- name: Cancel superseded Railway deploys'));
  assert.match(workflow, /if: success\(\) && github\.event_name == 'workflow_dispatch' && steps\.railway-config\.outputs\.enabled == 'true'/);
  assert.match(workflow, /gsub\("<"; "&lt;"\)/);
});

test('deploy receipt stays quiet on held manual runs and covers a full daily batch', () => {
  const workflow = fs.readFileSync(path.join(PROJECT_ROOT, '.github', 'workflows', 'verify-deploy-comment.yml'), 'utf8');
  assert.match(workflow, /dispatch_not_urgent\|dispatch_not_main\|dispatch_prod_at_head\)/);
  assert.ok(workflow.indexOf('dispatch_not_urgent|') < workflow.indexOf('RANGE_BASE="${MERGE_SHA}~1"\n          COMMITS='));
  assert.match(workflow, /head -n 300\)/);
  assert.doesNotMatch(workflow, /head -n 50\)/);
});

test('Publish Tessl workflow verifies exports and only publishes when a Tessl token exists', () => {
  const workflow = fs.readFileSync(path.join(PROJECT_ROOT, '.github', 'workflows', 'publish-tessl.yml'), 'utf8');

  assert.match(workflow, /name: Publish Tessl Tiles/);
  assert.match(workflow, /concurrency:/);
  assert.match(workflow, /group:\s*publish-tessl-\$\{\{\s*github\.workflow\s*\}\}-\$\{\{\s*github\.ref\s*\}\}/);
  assert.match(workflow, /cancel-in-progress:\s*true/);
  assert.doesNotMatch(workflow, /^permissions:\n\s+contents:\s+read/m);
  assert.match(workflow, /jobs:\s+export:\s+permissions:\s+contents:\s+read/s);
  assert.match(workflow, /jobs:\s+export:.*?plan_publish:\s+needs:\s+export\s+runs-on:/s);
  assert.match(workflow, /publish:\s+needs:\s+\[export, plan_publish\]\s+if:\s+\$\{\{\s*needs\.plan_publish\.outputs\.should_publish == 'true'\s*\}\}\s+permissions:\s+contents:\s+read/s);
  assert.match(workflow, /npm run tessl:verify/);
  assert.match(workflow, /npm run prove:tessl/);
  assert.match(workflow, /npm run tessl:export -- --out-dir=.artifacts\/tessl/);
  assert.match(workflow, /name: Plan Tessl publish action/);
  assert.match(workflow, /TESSL_API_TOKEN: \$\{\{ secrets\.TESSL_API_TOKEN \}\}/);
  assert.match(workflow, /should_publish=true/);
  assert.match(workflow, /should_publish=false/);
  assert.match(workflow, /if: \$\{\{ needs\.plan_publish\.outputs\.should_publish == 'true' \}\}/);
  assert.match(workflow, /uses: tesslio\/publish@main/);
  assert.match(workflow, /token: \$\{\{ env\.TESSL_API_TOKEN \}\}/);
  assert.match(workflow, /matrix:\s+tile:/s);
  assert.match(workflow, /agent-memory/);
  assert.match(workflow, /thumbgate-feedback/);
});

test('Dependabot auto-merge trusts the pull request author instead of the triggering actor', () => {
  const workflow = fs.readFileSync(path.join(PROJECT_ROOT, '.github', 'workflows', 'dependabot-automerge.yml'), 'utf8');

  assert.match(workflow, /pull_request_target:/);
  assert.match(workflow, /github\.event\.pull_request\.user\.login == 'dependabot\[bot\]'/);
  assert.doesNotMatch(workflow, /if:\s*github\.actor == 'dependabot\[bot\]'/);
  assert.match(workflow, /issues:\s+write/s);
  assert.match(workflow, /GH_TOKEN:\s*\$\{\{\s*secrets\.GH_PAT \|\| github\.token\s*\}\}/);
  assert.match(workflow, /group:\s*dependabot-automerge-\$\{\{\s*github\.event\.pull_request\.number \|\| github\.run_id\s*\}\}/);
  assert.match(workflow, /jobs:\s+dependabot-automerge:\s+name:\s*dependabot-automerge/s);
  assert.doesNotMatch(workflow, /THUMBGATE_MAIN_MERGE_PROVIDER/);
  assert.match(workflow, /name: Enable GitHub native auto-merge/);
  assert.match(workflow, /name:\s*Checkout trusted base workflow tools/);
  assert.match(workflow, /name:\s*Checkout Dependabot head/);
  assert.match(workflow, /name:\s*Add generated changeset for manifest-only dependency bumps/);
  assert.match(workflow, /package\.json\|package-lock\.json\|workers\/package\.json\|workers\/package-lock\.json/);
  assert.match(workflow, /rel_path="\.changeset\/dependabot-pr-\$\{PR_NUMBER\}\.md"/);
  assert.match(workflow, /node scripts\/dependabot-changeset\.js --title "\$PR_TITLE" --output "\.dependabot-head\/\$\{rel_path\}"/);
  assert.match(workflow, /git -C \.dependabot-head status --porcelain -- "\$rel_path"/);
  assert.match(workflow, /git -C \.dependabot-head add "\$rel_path"/);
  assert.doesNotMatch(workflow, /output_path="\.dependabot-head\/\.changeset\//);
  assert.doesNotMatch(workflow, /git -C \.dependabot-head diff --quiet -- "\$output_path"/);
  assert.match(workflow, /git -C \.dependabot-head push origin "HEAD:\$\{HEAD_REF\}"/);
  assert.match(workflow, /gh api\s+-X PUT\s+"repos\/\$\{GITHUB_REPOSITORY\}\/pulls\/\$\{PR_NUMBER\}\/auto-merge"/);
  assert.match(workflow, /merge_method=squash/);
  assert.doesNotMatch(workflow, /-f body='\/trunk merge'/);
});

test('Publish Claude Plugin workflow builds the MCPB and review zip and uploads channel-safe release assets', () => {
  const workflow = fs.readFileSync(path.join(PROJECT_ROOT, '.github', 'workflows', 'publish-claude-plugin.yml'), 'utf8');

  assert.match(workflow, /name: Publish Claude Plugin/);
  assert.match(workflow, /concurrency:/);
  assert.match(workflow, /group:\s*publish-claude-plugin-\$\{\{\s*github\.workflow\s*\}\}-\$\{\{\s*github\.ref\s*\}\}/);
  assert.match(workflow, /cancel-in-progress:\s*true/);
  assert.match(workflow, /npm ci --onnxruntime-node-install-cuda=skip/);
  assert.match(workflow, /npm run build:claude-mcpb/);
  assert.match(workflow, /npm run build:claude-review-zip/);
  assert.match(workflow, /scripts\/distribution-surfaces/);
  assert.match(workflow, /version=\$\(node -p "require\('\.\/package\.json'\)\.version"\)/);
  assert.match(workflow, /versioned_bundle=\$\(node -e "const \{ getClaudePluginVersionedAssetName \} = require\('\.\/scripts\/distribution-surfaces'\); process\.stdout\.write\(getClaudePluginVersionedAssetName\(\)\)"\)/);
  assert.match(workflow, /channel_bundle=\$\(node -e "const \{ getClaudePluginChannelAssetName \} = require\('\.\/scripts\/distribution-surfaces'\); process\.stdout\.write\(getClaudePluginChannelAssetName\(\)\)"\)/);
  assert.match(workflow, /versioned_review=\$\(node -e "const \{ getClaudePluginReviewVersionedAssetName \} = require\('\.\/scripts\/distribution-surfaces'\); process\.stdout\.write\(getClaudePluginReviewVersionedAssetName\(\)\)"\)/);
  assert.match(workflow, /channel_review=\$\(node -e "const \{ getClaudePluginReviewChannelAssetName \} = require\('\.\/scripts\/distribution-surfaces'\); process\.stdout\.write\(getClaudePluginReviewChannelAssetName\(\)\)"\)/);
  assert.match(workflow, /is_prerelease=\$\(node -e "const \{ isPrereleaseVersion \} = require\('\.\/scripts\/distribution-surfaces'\); process\.stdout\.write\(String\(isPrereleaseVersion\(\)\)\)"\)/);
  assert.doesNotMatch(workflow, /require\\+"/);
  assert.match(workflow, /claude-plugin-assets/);
  assert.match(workflow, /gh release create/);
  assert.match(workflow, /gh release upload/);
  assert.match(workflow, /--clobber/);
  assert.match(workflow, /Create release asset aliases/);
  assert.match(workflow, /steps\.assets\.outputs\.channel_bundle/);
  assert.match(workflow, /steps\.assets\.outputs\.channel_review/);
  assert.match(workflow, /--prerelease/);
});

test('Publish Codex Plugin workflow builds the zip bundle and uploads channel-safe release assets', () => {
  const workflow = fs.readFileSync(path.join(PROJECT_ROOT, '.github', 'workflows', 'publish-codex-plugin.yml'), 'utf8');

  assert.match(workflow, /name: Publish Codex Plugin/);
  assert.match(workflow, /concurrency:/);
  assert.match(workflow, /group:\s*publish-codex-plugin-\$\{\{\s*github\.workflow\s*\}\}-\$\{\{\s*github\.ref\s*\}\}/);
  assert.match(workflow, /cancel-in-progress:\s*true/);
  assert.match(workflow, /npm ci --onnxruntime-node-install-cuda=skip/);
  assert.match(workflow, /npm run prove:adapters/);
  assert.match(workflow, /npm run build:codex-plugin/);
  assert.match(workflow, /scripts\/distribution-surfaces/);
  assert.match(workflow, /version=\$\(node -p "require\('\.\/package\.json'\)\.version"\)/);
  assert.match(workflow, /versioned_asset=\$\(node -e "const \{ getCodexPluginVersionedAssetName \} = require\('\.\/scripts\/distribution-surfaces'\); process\.stdout\.write\(getCodexPluginVersionedAssetName\(\)\)"\)/);
  assert.match(workflow, /channel_asset=\$\(node -e "const \{ getCodexPluginChannelAssetName \} = require\('\.\/scripts\/distribution-surfaces'\); process\.stdout\.write\(getCodexPluginChannelAssetName\(\)\)"\)/);
  assert.match(workflow, /is_prerelease=\$\(node -e "const \{ isPrereleaseVersion \} = require\('\.\/scripts\/distribution-surfaces'\); process\.stdout\.write\(String\(isPrereleaseVersion\(\)\)\)"\)/);
  assert.match(workflow, /codex-plugin-zip/);
  assert.match(workflow, /gh release create/);
  assert.match(workflow, /gh release upload/);
  assert.match(workflow, /--clobber/);
  assert.match(workflow, /Create channel asset alias/);
  assert.match(workflow, /steps\.assets\.outputs\.channel_asset/);
  assert.match(workflow, /--prerelease/);
});

test('Agent auto-merge workflow submits queue requests instead of polling its own check state', () => {
  const workflow = fs.readFileSync(path.join(PROJECT_ROOT, '.github', 'workflows', 'agent-automerge.yml'), 'utf8');

  assert.match(workflow, /issues:\s+write/s);
  assert.match(workflow, /GH_TOKEN:\s*\$\{\{\s*secrets\.GH_PAT \|\| github\.token\s*\}\}/);
  assert.match(workflow, /group:\s*agent-automerge-/);
  assert.match(workflow, /jobs:\s+agent-automerge:\s+name:\s*agent-automerge/s);
  assert.match(workflow, /THUMBGATE_MAIN_MERGE_PROVIDER:\s*trunk/);
  assert.match(workflow, /node scripts\/pr-manager\.js "\$PR_NUMBER"/);
  assert.match(workflow, /workflow_run:/);
  assert.doesNotMatch(workflow, /gh pr checks "\$PR_URL"/);
  assert.doesNotMatch(workflow, /timeout_seconds=1800/);
});

test('Agent auto-merge queues fix/feat/chore branches and never auto-approves', () => {
  const workflow = fs.readFileSync(path.join(PROJECT_ROOT, '.github', 'workflows', 'agent-automerge.yml'), 'utf8');

  assert.match(workflow, /fix\/\*/);
  assert.match(workflow, /feat\/\*/);
  assert.match(workflow, /chore\/\*/);
  assert.doesNotMatch(workflow, /event:\s*"APPROVE"/);
  assert.doesNotMatch(workflow, /Auto-approved by agent automerge policy/);
  assert.doesNotMatch(workflow, /pulls\.createReview/);
});

test('merge workflows never arm raw GitHub auto-merge before terminal quality checks', () => {
  const workflowsDir = path.join(PROJECT_ROOT, '.github', 'workflows');
  const workflowFiles = [
    'agent-automerge.yml',
    'dependabot-automerge.yml',
    'merge-branch.yml',
  ];

  for (const workflowFile of workflowFiles) {
    const workflow = fs.readFileSync(path.join(workflowsDir, workflowFile), 'utf8');
    assert.doesNotMatch(workflow, /gh\s+pr\s+merge[^\n]*--auto/, `${workflowFile} must not use raw gh pr merge --auto`);
  }

  const agentWorkflow = fs.readFileSync(path.join(workflowsDir, 'agent-automerge.yml'), 'utf8');
  assert.match(agentWorkflow, /name: Request merge automation/);
  assert.match(agentWorkflow, /node scripts\/pr-manager\.js "\$PR_NUMBER"/);

  const dependabotWorkflow = fs.readFileSync(path.join(workflowsDir, 'dependabot-automerge.yml'), 'utf8');
  assert.match(dependabotWorkflow, /name: Enable GitHub native auto-merge/);
  assert.doesNotMatch(dependabotWorkflow, /gh pr checks "\$PR_URL"/);
  assert.doesNotMatch(dependabotWorkflow, /gh pr checks "\$PR_URL" --required/);

  const mergeBranchWorkflow = fs.readFileSync(path.join(workflowsDir, 'merge-branch.yml'), 'utf8');
  assert.match(mergeBranchWorkflow, /node scripts\/pr-manager\.js "\$PR_NUMBER"/);
});

test('Agent auto-merge workflow records merge submission without waiting for the final merge commit', () => {
  const workflow = fs.readFileSync(path.join(PROJECT_ROOT, '.github', 'workflows', 'agent-automerge.yml'), 'utf8');

  assert.match(workflow, /name: Request merge automation/);
  assert.match(workflow, /### Merge automation/);
  assert.match(workflow, /Evaluator: \\`node scripts\/pr-manager\.js\\`/);
  assert.doesNotMatch(workflow, /gh pr view "\$PR_URL" --json state,mergeCommit,url,title/);
  assert.doesNotMatch(workflow, /Final merge commit:/);
});

test('Merge branch workflow requests trunk merge for main instead of forcing GitHub auto-merge', () => {
  const workflow = fs.readFileSync(path.join(PROJECT_ROOT, '.github', 'workflows', 'merge-branch.yml'), 'utf8');

  assert.match(workflow, /issues:\s+write/s);
  assert.match(workflow, /GH_TOKEN:\s*\$\{\{\s*secrets\.GH_PAT \|\| github\.token\s*\}\}/);
  assert.match(workflow, /THUMBGATE_MAIN_MERGE_PROVIDER:\s*trunk/);
  assert.match(workflow, /gh api "repos\/\$\{GITHUB_REPOSITORY\}\/issues\/\$\{PR_NUMBER\}\/comments"/);
  assert.match(workflow, /-f body='\/trunk merge'/);
  assert.match(workflow, /if \[ "\$\{THUMBGATE_MAIN_MERGE_PROVIDER\}" = "trunk" \]/);
});

test('Sentry release workflow serializes main release stamping', () => {
  const workflow = fs.readFileSync(path.join(PROJECT_ROOT, '.github', 'workflows', 'sentry-release.yml'), 'utf8');

  assert.match(workflow, /concurrency:/);
  assert.match(workflow, /group:\s*sentry-release-\$\{\{\s*github\.workflow\s*\}\}-\$\{\{\s*github\.ref\s*\}\}/);
  assert.match(workflow, /cancel-in-progress:\s*true/);
  assert.match(workflow, /uses: getsentry\/action-release@[0-9a-f]{40} # v3(?=\s|$)/);
});

test('Sentry records a production deploy only after Railway health proves the build is live', () => {
  const read = (name) => fs.readFileSync(path.join(PROJECT_ROOT, '.github', 'workflows', name), 'utf8');
  assert.doesNotMatch(read('sentry-release.yml'), /^\s+environment:/m);

  const deploy = read('deploy-railway.yml');
  const record = deploy.indexOf('- name: Record the verified deploy in Sentry');
  assert.ok(record > deploy.indexOf('Deployment verification failed after'));
  assert.match(deploy, /name: Verify deployment health\n\s+id: health\n/);
  assert.match(deploy.slice(record), /if: \$\{\{ !cancelled\(\) && steps\.health\.outcome == 'success' \}\}/);
  assert.match(deploy.slice(record), /environment: production\n\s+version: \$\{\{ github\.sha \}\}/);
});

test('managed GitHub Actions workflows positively enforce 40-char SHA pins and v4->v7 setup-node auto-cache guard', () => {
  let yamlLoad = null;
  try { yamlLoad = require('js-yaml').load; } catch { /* fall back to Ruby Psych in zero-node_modules worktrees */ }
  const parsedCache = new Map();
  const parseWorkflow = (filePath, raw) => {
    if (parsedCache.has(filePath)) return parsedCache.get(filePath);
    const parsed = yamlLoad
      ? yamlLoad(raw)
      : JSON.parse(execFileSync(
        'ruby',
        ['-ryaml', '-rdate', '-rjson', '-e', 'puts JSON.generate(YAML.safe_load(File.read(ARGV[0]), aliases: true, permitted_classes: [Date, Time]))', filePath],
        { encoding: 'utf8' },
      ));
    parsedCache.set(filePath, parsed);
    return parsed;
  };
  const workflowsDir = path.join(PROJECT_ROOT, '.github', 'workflows');
  const managedActionRe = /^(?:actions\/checkout|actions\/setup-node|SonarSource\/sonarqube-scan-action|anthropics\/claude-code-action|getsentry\/action-release)(?:\/[^\s@]+)?$/i;
  // Pre-existing untouched workflows on main still carrying @v7 tags (out of scope for #7059 group bump).
  const legacyUnpinned = new Set([
    'agent-arm-benchmark.yml',
    'find-ga-env.yml',
    'find-ga-id.yml',
    'ga4-fix.yml',
    'plugin-eval.yml',
  ]);
  const workflowFiles = fs.readdirSync(workflowsDir).filter((name) => /\.ya?ml$/.test(name)).sort();
  let checkedPins = 0;

  for (const name of workflowFiles) {
    if (legacyUnpinned.has(name)) continue;
    const filePath = path.join(workflowsDir, name);
    const raw = fs.readFileSync(filePath, 'utf8');
    const doc = parseWorkflow(filePath, raw);
    const jobs = doc && doc.jobs && typeof doc.jobs === 'object' ? Object.values(doc.jobs) : [];
    let yamlManagedCount = 0;
    for (const job of jobs) {
      for (const step of (job && Array.isArray(job.steps) ? job.steps : [])) {
        if (!step || typeof step.uses !== 'string') continue;
        const trimmedUses = step.uses.trim();
        const atIdx = trimmedUses.lastIndexOf('@');
        if (atIdx === -1) {
          assert.doesNotMatch(trimmedUses, managedActionRe, `${name}: managed action ${trimmedUses} is missing @<40-char SHA>`);
          continue;
        }
        const action = trimmedUses.slice(0, atIdx).trim();
        const ref = trimmedUses.slice(atIdx + 1).trim();
        if (!managedActionRe.test(action)) continue;
        yamlManagedCount += 1;
        checkedPins += 1;
        assert.match(ref, /^[0-9a-f]{40}$/, `${name}: ${action}@${ref} must be pinned to a 40-char commit SHA`);
      }
    }
    let lineCommentCount = 0;
    for (const line of raw.split('\n')) {
      if (/^\s*#/.test(line)) continue;
      const m = line.match(/^\s*(?:-\s+)?uses:\s*['"]?([^\s@#'"]+)@([^\s#'"]+)['"]?(.*)$/);
      if (!m || !managedActionRe.test(m[1])) continue;
      lineCommentCount += 1;
      assert.match(m[2], /^[0-9a-f]{40}$/, `${name}: ${m[1]}@${m[2]} must use a 40-char SHA`);
      assert.match(m[3], /^\s+#\s*v\d+(?:\.\d+\.\d+)?(?:\s|$)/, `${name}: ${m[1]}@${m[2]} must carry trailing # vX[.Y.Z] comment`);
    }
    assert.equal(lineCommentCount, yamlManagedCount, `${name}: every YAML-parsed managed uses: step (${yamlManagedCount}) must have a matching trailing-comment uses: line (${lineCommentCount})`);
  }
  assert.ok(checkedPins >= 100, `expected >=100 managed SHA pins across workflows, checked ${checkedPins}`);

  const expectedCounts = {
    'design-drift.yml': { checkout: 1, setupNode: 1 },
    'eval-second-family.yml': { checkout: 1, setupNode: 1 },
    'learning-benchmark.yml': { checkout: 1, setupNode: 1 },
    'proofs.yml': { checkout: 2, setupNode: 0 },
  };
  for (const [name, counts] of Object.entries(expectedCounts)) {
    const filePath = path.join(workflowsDir, name);
    const doc = parseWorkflow(filePath, fs.readFileSync(filePath, 'utf8'));
    const steps = Object.values((doc && doc.jobs) || {}).flatMap((job) => (job && Array.isArray(job.steps) ? job.steps : []));
    const checkouts = steps.filter((s) => typeof s?.uses === 'string' && /^actions\/checkout@[0-9a-f]{40}$/i.test(s.uses.trim()));
    const setupNodes = steps.filter((s) => typeof s?.uses === 'string' && /^actions\/setup-node@[0-9a-f]{40}$/i.test(s.uses.trim()));
    assert.equal(checkouts.length, counts.checkout, `${name}: expected ${counts.checkout} SHA-pinned checkout step(s)`);
    assert.equal(setupNodes.length, counts.setupNode, `${name}: expected ${counts.setupNode} SHA-pinned setup-node step(s)`);
    for (const step of setupNodes) {
      assert.equal(
        step.with && step.with['package-manager-cache'],
        false,
        `${name}: actions/setup-node step must set with.package-manager-cache: false`,
      );
    }
  }
});

test('GitHub Actions workflows never use bare npm ci for onnxruntime installs', () => {
  const workflowsDir = path.join(PROJECT_ROOT, '.github', 'workflows');
  const workflowFiles = fs.readdirSync(workflowsDir).filter((name) => name.endsWith('.yml'));

  for (const workflowFile of workflowFiles) {
    const workflow = fs.readFileSync(path.join(workflowsDir, workflowFile), 'utf8');

    assert.doesNotMatch(
      workflow,
      /^\s*run:\s*npm ci\s*$/m,
      `${workflowFile} should not use bare npm ci`
    );
  }

  // The previous hardcoded check for gtm-autonomous-loop.yml's
  // onnxruntime-node-install-cuda=skip flag was retired with the workflow
  // itself on 2026-06-06 (post-Reddit credibility cleanup). The generic
  // bare-npm-ci loop above still guards every remaining workflow.
});

test('.env.example documents the active operator and analytics variables without stale one-time Stripe or xAI keys', () => {
  const envExample = fs.readFileSync(path.join(PROJECT_ROOT, '.env.example'), 'utf8');

  assert.match(envExample, /^# GH_PAT=/m);
  assert.match(envExample, /^# PLAUSIBLE_API_KEY=/m);
  assert.match(envExample, /^# PLAUSIBLE_SITE_ID=/m);
  assert.match(envExample, /^# TESSL_WORKSPACE=/m);
  assert.doesNotMatch(envExample, /^# STRIPE_ONE_TIME_PRICE_ID=/m);
  assert.doesNotMatch(envExample, /^# XAI_API_KEY=/m);
});

test('.gitignore keeps local SQLite sidecars out of git status and removes stale aider exceptions', () => {
  const gitignore = fs.readFileSync(path.join(PROJECT_ROOT, '.gitignore'), 'utf8');

  assert.match(gitignore, /^\.claude\/memory\/\*\.sqlite\*$/m);
  assert.doesNotMatch(gitignore, /^!\.env\.aider\.example$/m);
});

test('plugin and IDE workflows pin gh release create to the triggering commit', () => {
  // On 2026-12-02 a plugin workflow on the 1.72.0 release commit created the
  // GitHub Release with the default target (moving main). main had already moved
  // to the next merge, so tag v1.72.0 landed on a non-release commit and
  // publish-decision.js refused every later npm publish of 1.72.0.
  const dir = path.join(__dirname, '..', '.github', 'workflows');
  for (const name of ['publish-claude-plugin.yml', 'publish-codex-plugin.yml', 'publish-ide-marketplace.yml']) {
    const body = fs.readFileSync(path.join(dir, name), 'utf8');
    const creates = body.split('\n').filter((line) => line.includes('gh release create'));
    assert.ok(creates.length > 0, `${name} should create the release`);
    for (const line of creates) {
      assert.match(line, /--target "\$\{GITHUB_SHA\}"/, `${name}: ${line.trim()}`);
    }
  }
});

test('CI merges shard coverage incrementally so c8 stays inside its heap', () => {
  const workflow = require('node:fs').readFileSync(require('node:path').join(__dirname, '..', '.github', 'workflows', 'ci.yml'), 'utf8');
  assert.match(workflow, /npx c8 report \\\n\s+--merge-async \\\n\s+--temp-directory \.coverage\/raw/);
});
