// Posts ONE card per pull request to Slack #netlify, and only when the PR visibly changes the site.
// The workflow (.github/workflows/netlify-visual-check.yml) proves who it is with a GitHub Actions
// OIDC token, so no shared secret has to live in GitHub. Quiet results (no visible change, or noise
// below the threshold) post nothing; the screenshots stay in the workflow run artifact.
import { AUDIENCE, REPO, githubJwks, postToSlack, verifyWorkflowOidc } from './lib/oidc.mjs';
import { clean, headline } from './lib/plain.mjs';

export { AUDIENCE, REPO };

const WORKFLOWS = ['netlify-visual-check.yml'];
// Below this share of a page, a diff is a timestamp or version string, not a design change.
export const MATERIAL_PCT = 0.5;

export const verifyOidc = (token, jwks, now) => verifyWorkflowOidc(token, jwks, WORKFLOWS, now);

function describe(p) {
  const name = clean(p.page, 60);
  const pct = Number(p.changedPct);
  if (p.status === 'new') return { name, text: `${name} (new page)`, material: true };
  if (p.status === 'removed') return { name, text: `${name} (removed)`, material: true };
  if (p.status === 'changed') {
    if (Number.isFinite(pct) && pct > 0) return { name, text: `${name} (${pct}% of the page)`, material: pct >= MATERIAL_PCT };
    return { name, text: `${name} (layout shifted)`, material: true };
  }
  return { name, text: name, material: false };
}

// Slack message for one PR, or null when nothing visibly changed.
export function formatVisual(report) {
  const pr = Number(report?.pr);
  if (!Number.isInteger(pr) || pr <= 0) return null;
  const rows = (Array.isArray(report.pages) ? report.pages : []).slice(0, 12).map(describe).filter((r) => r.name);
  const changed = rows.filter((r) => r.material);
  if (!changed.length) return null;
  const title = headline(report.title || `Pull request ${pr}`);
  const base = `https://deploy-preview-${pr}--thumbgate.netlify.app`;
  const links = [`<${base}/${encodeURI(changed[0].name === 'index.html' ? '' : changed[0].name)}|Live preview>`];
  const artifact = String(report.artifactUrl || '');
  if (artifact.startsWith(`https://github.com/${REPO}/actions/runs/`)) links.push(`<${artifact}|Before/after screenshots>`);
  links.push(`<https://github.com/${REPO}/pull/${pr}|Pull request #${pr}>`);
  const quiet = rows.length - changed.length;
  return {
    text: `Site change in PR #${pr}: ${title}`,
    blocks: [
      { type: 'section', text: { type: 'mrkdwn', text: `:frame_with_picture: *Site change · PR #${pr}*\n${title}` } },
      {
        type: 'section',
        fields: [
          { type: 'mrkdwn', text: `*What changed*\n${changed.map((r) => r.text).join('\n')}` },
          { type: 'mrkdwn', text: `*Status*\nPreview is up. Not live on thumbgate.ai until the PR merges.${quiet ? `\n${quiet} other checked page${quiet === 1 ? '' : 's'} unchanged.` : ''}` },
        ],
      },
      { type: 'context', elements: [{ type: 'mrkdwn', text: links.join('  ·  ') }] },
    ],
  };
}

export default async (req) => {
  if (req.method !== 'POST') return new Response('POST only', { status: 405 });
  const token = (req.headers.get('authorization') || '').replace(/^Bearer\s+/i, '');
  const claims = verifyOidc(token, await githubJwks().catch(() => null));
  if (!claims) return new Response('bad token', { status: 401 });
  let report;
  try {
    report = JSON.parse(await req.text());
  } catch {
    return new Response('bad json', { status: 400 });
  }
  const payload = formatVisual(report);
  if (!payload) return new Response('quiet: no visible site change', { status: 202 });
  return postToSlack(payload);
};

export const config = { path: '/hooks/visual-check' };
