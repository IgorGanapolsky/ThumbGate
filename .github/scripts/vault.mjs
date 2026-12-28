#!/usr/bin/env node
// One vault for ThumbGate's secrets: Google Secret Manager, project thumbgate-analytics.
// GitHub signs in with its own short-lived identity, so no Google key is stored anywhere.
// Six bundles (one JSON object each) stay inside Google's free tier of 6 active versions.
// Prints names and "same", "changed" or "missing", never a value. The one exception is the ::add-mask::
// line in "read", which GitHub consumes to hide that value in every later log line.
import { execFileSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export const PROJECT = 'thumbgate-analytics';
export const BUNDLES = {
  'tg-payments': ['STRIPE_SECRET_KEY', 'STRIPE_WEBHOOK_SECRET', 'STRIPE_PUBLISHABLE_KEY', 'STRIPE_PRICE_ID', 'STRIPE_PRODUCT_ID'],
  'tg-deploy': ['RAILWAY_TOKEN', 'RAILWAY_API_TOKEN', 'THUMBGATE_API_KEY', 'THUMBGATE_OPERATOR_KEY', 'THUMBGATE_OWNER_EMAILS', 'THUMBGATE_TRIAL_EMAIL_FROM', 'RESEND_API_KEY', 'ADMIN_TOKEN'],
  'tg-publish': ['NPM_TOKEN', 'OVSX_PAT', 'TESSL_API_TOKEN', 'SONAR_TOKEN', 'SENTRY_AUTH_TOKEN'],
  'tg-ai': ['ANTHROPIC_API_KEY', 'OPENROUTER_API_KEY', 'PERPLEXITY_API_KEY', 'NVIDIA_API_KEY', 'NEBIUS_API_KEY', 'SUBQ_API_KEY'],
  'tg-social': ['SLACK_ALERTS_WEBHOOK_URL', 'DEVTO_API_KEY', 'LINKEDIN_ACCESS_TOKEN', 'LINKEDIN_PERSON_URN', 'REDDIT_CLIENT_ID', 'REDDIT_CLIENT_SECRET', 'REDDIT_USERNAME', 'REDDIT_PASSWORD',
    'ZERNIO_API_KEY', 'ZERNIO_PROFILE_ID', 'ZERNIO_INSTAGRAM_ACCOUNT_ID', 'ZERNIO_LINKEDIN_ACCOUNT_ID', 'ZERNIO_REDDIT_ACCOUNT_ID', 'ZERNIO_TIKTOK_ACCOUNT_ID', 'ZERNIO_YOUTUBE_ACCOUNT_ID'],
  'tg-github': ['GH_PAT', 'THUMBGATE_MAINTENANCE_GH_TOKEN'],
};

/** Merge the values GitHub holds into the bundle. A blank GitHub value never erases a vault value. */
export function plan(names, current, env) {
  const next = { ...current };
  const report = {};
  for (const name of names) {
    const value = env[name];
    if (value) next[name] = value;
    report[name] = !next[name] ? 'missing' : next[name] === current[name] ? 'same' : 'changed';
  }
  return { next, report, changed: Object.values(report).includes('changed') };
}

const gcloud = (args, input) => execFileSync('gcloud', [...args, `--project=${PROJECT}`, '--quiet'], { input, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] });

/** An entry with no version yet reads as empty. Any other failure stops the run, without echoing output. */
export function readBundle(bundle, run = gcloud) {
  let text;
  try { text = run(['secrets', 'versions', 'access', 'latest', `--secret=${bundle}`]); } catch (error) {
    if (/NOT_FOUND/.test(String(error.stderr || ''))) return {};
    throw new Error(`Could not read ${bundle}: ${/PERMISSION_DENIED/.test(String(error.stderr || '')) ? 'permission denied' : 'gcloud failed'}`);
  }
  try { return JSON.parse(text); } catch { throw new Error(`${bundle} does not hold a JSON object`); }
}

export function main([command, bundle, ...wanted], env = process.env, run = gcloud) {
  const names = BUNDLES[bundle];
  if (!names) throw new Error(`Unknown bundle. Use one of: ${Object.keys(BUNDLES).join(', ')}`);
  const current = readBundle(bundle, run);
  if (command === 'read') {
    for (const name of wanted) {
      if (!names.includes(name)) throw new Error(`${name} is not part of ${bundle}`);
      const value = current[name] || '';
      if (/[\r\n]/.test(value)) throw new Error(`${name} spans lines and cannot be passed on safely`);
      if (value) {
        process.stdout.write(`::add-mask::${value}\n`);
        appendFileSync(env.GITHUB_OUTPUT, `${name}=${value}\n`);
      }
      console.log(`${name}: ${value ? 'loaded from the vault' : 'not in the vault yet'}`);
    }
    return;
  }
  if (command !== 'check' && command !== 'copy') throw new Error('Use check, copy or read');
  const { next, report, changed } = plan(names, current, env);
  for (const [name, state] of Object.entries(report)) console.log(`${bundle} ${name}: ${state}`);
  if (command === 'check') return;
  if (!changed) { console.log(`${bundle}: already up to date`); return; }
  run(['secrets', 'versions', 'add', bundle, '--data-file=-'], JSON.stringify(next));
  const saved = readBundle(bundle, run);
  if (names.some((name) => (next[name] || '') !== (saved[name] || ''))) throw new Error(`${bundle}: the saved copy does not match`);
  console.log(`${bundle}: saved and read back, all values match`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { main(process.argv.slice(2)); } catch (error) { console.error(`::error::${error.message}`); process.exitCode = 1; }
}
