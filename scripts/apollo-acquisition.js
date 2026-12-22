#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const LEGACY_CONFIG = path.join(__dirname, '..', 'sales', 'apollo-buyer-search.json');
const QUARANTINED_CONFIG = path.join(__dirname, '..', 'docs', 'commercial', 'sales', 'apollo-buyer-search.json');
// 2026-12-20: the buyer-search config (target companies, buyer titles) moved out of the
// public repo. Order: legacy sales/ path, THUMBGATE_APOLLO_CONFIG, private
// ~/.thumbgate/apollo-buyer-search.json, legacy docs/commercial path (old checkouts).
// With none present the default config is simply absent and plans as an empty config
// (no organization scans); an explicit --config that is missing still fails.
const PRIVATE_CONFIG = process.env.THUMBGATE_APOLLO_CONFIG
  || path.join(process.env.HOME || '', '.thumbgate', 'apollo-buyer-search.json');
const DEFAULT_CONFIG = [LEGACY_CONFIG, PRIVATE_CONFIG, QUARANTINED_CONFIG].find((f) => fs.existsSync(f)) || PRIVATE_CONFIG;
const DEFAULT_INPUT = path.join(
  process.env.HOME || '',
  'Downloads',
  'ThumbGate_Client_Acquisition_July_2026.csv'
);
const GLOBAL_SEARCH_BACKEND = 'global_people';
const SAVED_CONTACTS_BACKEND = 'saved_contacts';

function parseCsvLine(line) {
  const cells = [];
  let value = '';
  let quoted = false;

  for (let index = 0; index < line.length; index += 1) {
    const char = line[index];
    if (char === '"') {
      if (quoted && line[index + 1] === '"') {
        value += '"';
        index += 1;
      } else {
        quoted = !quoted;
      }
    } else if (char === ',' && !quoted) {
      cells.push(value);
      value = '';
    } else {
      value += char;
    }
  }
  cells.push(value);
  return cells;
}

function parseCsv(text) {
  const lines = String(text || '')
    .replace(/^\uFEFF/, '')
    .split(/\r?\n/)
    .filter((line) => line.trim());
  if (!lines.length) return [];

  const headers = parseCsvLine(lines[0]).map((header) => header.trim());
  return lines.slice(1).map((line) => {
    const values = parseCsvLine(line);
    return Object.fromEntries(headers.map((header, index) => [header, values[index] || '']));
  });
}

function parseArgs(argv = process.argv.slice(2)) {
  const options = {
    config: DEFAULT_CONFIG,
    input: DEFAULT_INPUT,
    output: null,
    execute: false,
    configExplicit: false,
    inputExplicit: false,
    maxTargets: null,
    perPage: 25,
    includeTracker: true,
    includeOrganizations: true,
  };

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--execute') options.execute = true;
    else if (arg === '--skip-tracker') options.includeTracker = false;
    else if (arg === '--skip-organizations') options.includeOrganizations = false;
    else if (arg === '--input') {
      options.input = argv[++index];
      options.inputExplicit = true;
    }
    else if (arg === '--config') {
      options.config = argv[++index];
      options.configExplicit = true;
    }
    else if (arg === '--output') options.output = argv[++index];
    else if (arg === '--max-targets') options.maxTargets = Number.parseInt(argv[++index], 10);
    else if (arg === '--per-page') options.perPage = Number.parseInt(argv[++index], 10);
    else if (arg === '--help' || arg === '-h') options.help = true;
    else throw new Error(`Unknown argument: ${arg}`);
  }

  if (!Number.isInteger(options.perPage) || options.perPage < 1 || options.perPage > 100) {
    throw new Error('--per-page must be an integer from 1 to 100');
  }
  if (options.maxTargets !== null && (!Number.isInteger(options.maxTargets) || options.maxTargets < 1)) {
    throw new Error('--max-targets must be a positive integer');
  }
  return options;
}

function normalize(value) {
  return String(value || '').trim().toLowerCase();
}

function obfuscatedSurnameMatches(expectedSurname, candidateSurname) {
  const expected = normalize(expectedSurname).replace(/[^a-z0-9]/g, '');
  const candidate = normalize(candidateSurname).replace(/[^a-z0-9*]/g, '');
  if (!expected || !candidate) return false;
  if (!candidate.includes('*')) return candidate === expected;
  const [prefix = '', suffix = ''] = candidate.split(/\*+/);
  return expected.startsWith(prefix) && expected.endsWith(suffix);
}

function knownTargetIdentityMatches(targetName, candidate = {}) {
  const nameParts = normalize(targetName).split(/\s+/).filter(Boolean);
  if (nameParts.length < 2) return false;
  const expectedFirstName = nameParts[0];
  const expectedSurname = nameParts.at(-1);
  return normalize(candidate.firstName) === expectedFirstName
    && obfuscatedSurnameMatches(expectedSurname, candidate.lastNameObfuscated);
}

function suppressDuplicateOutreach(status) {
  return /contacted|routed|pending|invitation|sent|replied|booked|paid/i.test(String(status || ''));
}

function buildSearchPlan({ rows = [], config = {}, options = {} } = {}) {
  const organizations = Array.isArray(config.organizations) ? config.organizations : [];
  const organizationByName = new Map(organizations.map((entry) => [normalize(entry.name), entry]));
  const limitedRows = options.maxTargets ? rows.slice(0, options.maxTargets) : rows;
  const trackerSearches = options.includeTracker === false ? [] : limitedRows.map((row) => {
    const organization = organizationByName.get(normalize(row.organization));
    return {
      kind: 'known_target',
      campaignId: row.campaign_id || null,
      targetName: row.target_name,
      organization: row.organization || null,
      domain: organization?.domain || null,
      existingStatus: row.status || null,
      suppressDuplicateOutreach: suppressDuplicateOutreach(row.status),
      buyerSignal: row.buyer_signal || null,
      notes: row.notes || null,
    };
  }).filter((entry) => entry.targetName);

  const organizationSearches = options.includeOrganizations === false ? [] : organizations.map((organization) => ({
    kind: 'organization_buyer_scan',
    organization: organization.name,
    domain: organization.domain,
    reason: organization.reason,
    titles: config.titles || [],
    seniority: config.seniority || [],
  }));

  return {
    buyerHypothesis: config.buyerHypothesis || null,
    trackerSearches,
    organizationSearches,
  };
}

function runApollo(args, { runner = spawnSync } = {}) {
  const result = runner('apollo', args, {
    encoding: 'utf8',
    timeout: 45000,
    maxBuffer: 10 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`apollo ${args.join(' ')} failed: ${String(result.stderr || '').trim()}`);
  }
  try {
    return JSON.parse(result.stdout);
  } catch (error) {
    throw new Error(`Apollo returned invalid JSON: ${error.message}`);
  }
}

function readCreditSnapshot(dependencies = {}) {
  return runApollo(['usage', 'credits', '--format', 'json'], dependencies);
}

function creditConsumption(snapshot = {}) {
  const stats = snapshot.credit_usage_stats || {};
  return Object.fromEntries(Object.entries(stats).map(([key, value]) => [key, Number(value?.consumed || 0)]));
}

function creditDelta(before = {}, after = {}) {
  const beforeUsage = creditConsumption(before);
  const afterUsage = creditConsumption(after);
  const keys = new Set([...Object.keys(beforeUsage), ...Object.keys(afterUsage)]);
  return Object.fromEntries([...keys].map((key) => [key, (afterUsage[key] || 0) - (beforeUsage[key] || 0)]));
}

function peopleFromResponse(response = {}) {
  return Array.isArray(response.people) ? response.people : [];
}

function contactsFromResponse(response = {}) {
  return Array.isArray(response.contacts) ? response.contacts : [];
}

function totalEntriesFromResponse(response = {}) {
  return Number(response.total_entries || response.pagination?.total_entries || 0);
}

function isGlobalSearchUnavailable(error) {
  return /API_INACCESSIBLE|not included in your Free plan/i.test(String(error?.message || error || ''));
}

function detectSearchBackend(dependencies = {}) {
  try {
    runApollo([
      'people', 'search', '--query', '__thumbgate_access_probe__',
      '--per-page', '1', '--format', 'json',
    ], dependencies);
    return { backend: GLOBAL_SEARCH_BACKEND, reason: null };
  } catch (error) {
    if (!isGlobalSearchUnavailable(error)) throw error;
    return {
      backend: SAVED_CONTACTS_BACKEND,
      reason: 'Apollo global People Search is unavailable on the current plan; using saved contacts only.',
    };
  }
}

function searchSavedContacts(query, perPage, dependencies = {}) {
  return runApollo([
    'contacts', 'search', '--query', query,
    '--per-page', String(perPage), '--format', 'json',
  ], dependencies);
}

function searchKnownTarget(spec, dependencies = {}) {
  const baseArgs = ['people', 'search', '--query', spec.targetName, '--per-page', '10', '--format', 'json'];
  if (spec.domain) {
    const domainResponse = runApollo([
      'people', 'search', '--query', spec.targetName,
      '--domain', spec.domain, '--per-page', '10', '--format', 'json',
    ], dependencies);
    if (peopleFromResponse(domainResponse).length) {
      return { response: domainResponse, strategy: 'name_and_domain' };
    }
  }
  return { response: runApollo(baseArgs, dependencies), strategy: 'name_only' };
}

function searchOrganizationBuyers(spec, perPage, dependencies = {}) {
  const args = [
    'people', 'search',
    '--domain', spec.domain,
    '--title', ...spec.titles,
    '--include-similar-titles',
    '--seniority', ...spec.seniority,
    '--per-page', String(perPage),
    '--format', 'json',
  ];
  return runApollo(args, dependencies);
}

function sanitizeCandidate(person = {}) {
  return {
    apolloId: person.id || null,
    firstName: person.first_name || null,
    lastNameObfuscated: person.last_name_obfuscated || person.last_name || null,
    title: person.title || null,
    organization: person.organization?.name || person.organization_name || null,
    hasEmail: Boolean(person.has_email || person.email),
    hasDirectPhone: person.has_direct_phone === 'Yes',
    lastRefreshedAt: person.last_refreshed_at || null,
    source: person.last_name_obfuscated ? GLOBAL_SEARCH_BACKEND : SAVED_CONTACTS_BACKEND,
    duplicateOutreachSuppressed: Boolean(
      person.last_activity_date
      || person.emailer_campaign_ids?.length
      || person.contact_campaign_statuses?.length
    ),
  };
}

function scoreOrganizationCandidate(candidate = {}) {
  const title = normalize(candidate.title);
  let score = 0;
  const reasons = [];
  const add = (points, reason) => {
    score += points;
    reasons.push(reason);
  };

  if (/chief ai officer/.test(title)) add(35, 'chief_ai_owner');
  else if (/\b(evp|svp|vice president|vp)\b/.test(title)) add(30, 'executive_owner');
  else if (/\b(managing director|group director|executive director|director)\b/.test(title)) add(22, 'director_owner');
  if (/ai governance|responsible ai|product compliance/.test(title)) add(30, 'governance_pain_owner');
  if (/ai platform|agentic|ai integration/.test(title)) add(25, 'agent_platform_owner');
  if (/ai transformation|intelligent automation/.test(title)) add(20, 'transformation_owner');
  if (/enterprise architecture|developer experience|developer productivity/.test(title)) add(15, 'architecture_or_developer_owner');
  if (candidate.hasEmail) add(5, 'business_email_available');

  return { priorityScore: score, priorityReasons: reasons };
}

function executeSearchPlan(plan, { perPage = 25, ...dependencies } = {}) {
  const beforeCredits = readCreditSnapshot(dependencies);
  const searchBackend = detectSearchBackend(dependencies);
  const trackerResults = plan.trackerSearches.map((spec) => {
    const search = searchBackend.backend === GLOBAL_SEARCH_BACKEND
      ? searchKnownTarget(spec, dependencies)
      : {
        response: searchSavedContacts(spec.targetName, 25, dependencies),
        strategy: SAVED_CONTACTS_BACKEND,
      };
    const rawCandidates = searchBackend.backend === GLOBAL_SEARCH_BACKEND
      ? peopleFromResponse(search.response)
      : contactsFromResponse(search.response);
    const candidates = rawCandidates
      .map((x) => sanitizeCandidate(x))
      .filter((candidate) => knownTargetIdentityMatches(spec.targetName, candidate))
      .filter((candidate) => !spec.organization || normalize(candidate.organization) === normalize(spec.organization));
    return {
      ...spec,
      searchStrategy: search.strategy,
      totalEntries: totalEntriesFromResponse(search.response),
      identityMatchCount: candidates.length,
      candidates,
    };
  });
  const organizationResults = plan.organizationSearches.map((spec) => {
    const response = searchBackend.backend === GLOBAL_SEARCH_BACKEND
      ? searchOrganizationBuyers(spec, perPage, dependencies)
      : searchSavedContacts(spec.organization, perPage, dependencies);
    const rawCandidates = searchBackend.backend === GLOBAL_SEARCH_BACKEND
      ? peopleFromResponse(response)
      : contactsFromResponse(response);
    const candidates = rawCandidates
      .map((x) => sanitizeCandidate(x))
      .filter((candidate) => normalize(candidate.organization) === normalize(spec.organization))
      .map((candidate) => ({ ...candidate, ...scoreOrganizationCandidate(candidate) }))
      .filter((candidate) => candidate.priorityScore > 0)
      .sort((left, right) => right.priorityScore - left.priorityScore);
    return {
      ...spec,
      searchStrategy: searchBackend.backend,
      totalEntries: totalEntriesFromResponse(response),
      candidates,
    };
  });
  const afterCredits = readCreditSnapshot(dependencies);
  const delta = creditDelta(beforeCredits, afterCredits);
  const consumed = Object.entries(delta).filter(([, value]) => value > 0);

  return {
    generatedAt: new Date().toISOString(),
    mode: 'search_only',
    searchBackend,
    safety: {
      createsContacts: false,
      enrichesPeople: false,
      enrollsSequences: false,
      sendsMessages: false,
      duplicateOutreachSuppressed: true,
      netNewSearchAvailable: searchBackend.backend === GLOBAL_SEARCH_BACKEND,
      savedContactsFallback: searchBackend.backend === SAVED_CONTACTS_BACKEND,
      creditDelta: delta,
      zeroCreditSearchVerified: consumed.length === 0,
    },
    buyerHypothesis: plan.buyerHypothesis,
    trackerSource: plan.trackerSource || null,
    trackerResults,
    organizationResults,
    credits: {
      before: beforeCredits,
      after: afterCredits,
    },
  };
}

function renderMarkdown(report) {
  const rows = report.organizationResults.flatMap((organization) => organization.candidates.map((candidate) => ({
    ...candidate,
    reason: organization.reason,
  })));
  const lines = [
    '# Apollo Buyer Search Report',
    '',
    `Generated: ${report.generatedAt}`,
    '',
    `Buyer hypothesis: ${report.buyerHypothesis}`,
    '',
    '## Safety proof',
    '',
    `- Search-only: ${report.mode === 'search_only' ? 'yes' : 'no'}`,
    `- Search backend: ${report.searchBackend.backend}`,
    `- Net-new search available: ${report.safety.netNewSearchAvailable ? 'yes' : 'no'}`,
    ...(report.searchBackend.reason ? [`- Provider constraint: ${report.searchBackend.reason}`] : []),
    `- Tracker loaded: ${report.trackerSource?.loaded ? 'yes' : 'no'}`,
    `- Credits consumed during this report run: ${Object.values(report.safety.creditDelta).reduce((sum, value) => sum + Math.max(0, value), 0)}`,
    '- Contacts created: 0',
    '- Sequences enrolled: 0',
    '- Messages sent: 0',
    '',
    '## New organization-level buyer candidates',
    '',
    '| Priority | Organization | Candidate | Title | Email available | Apollo ID |',
    '| ---: | --- | --- | --- | --- | --- |',
    ...rows.sort((left, right) => right.priorityScore - left.priorityScore).map((candidate) => `| ${candidate.priorityScore} | ${candidate.organization || ''} | ${candidate.firstName || ''} ${candidate.lastNameObfuscated || ''} | ${candidate.title || ''} | ${candidate.hasEmail ? 'yes' : 'no'} | ${candidate.apolloId || ''} |`),
    '',
    'Candidates remain research-only until identity and current ownership are independently verified. Existing tracker rows retain duplicate-outreach suppression.',
    '',
  ];
  return lines.join('\n');
}

function defaultOutputPath() {
  const date = new Date().toISOString().slice(0, 10);
  return path.join(process.cwd(), '.thumbgate', 'reports', `apollo-buyer-search-${date}.json`);
}

function writeReport(report, outputPath) {
  const resolved = path.resolve(outputPath || defaultOutputPath());
  fs.mkdirSync(path.dirname(resolved), { recursive: true });
  fs.writeFileSync(resolved, `${JSON.stringify(report, null, 2)}\n`);
  const markdownPath = resolved.replace(/\.json$/i, '.md');
  fs.writeFileSync(markdownPath, renderMarkdown(report));
  return { json: resolved, markdown: markdownPath };
}

function usage() {
  return `Usage: node scripts/apollo-acquisition.js [options]\n\n` +
    `  --execute                Run search-only Apollo lookups (no enrichment or sends)\n` +
    `  --input <csv>            Existing acquisition tracker\n` +
    `  --config <json>          Buyer titles and organization domains\n` +
    `  --output <json>          Report destination\n` +
    `  --max-targets <n>        Limit tracker lookups\n` +
    `  --per-page <n>           Organization candidates per query (1-100)\n` +
    `  --skip-tracker           Skip known-person deduplication searches\n` +
    `  --skip-organizations     Skip new organization buyer scans\n`;
}

function runCli(argv = process.argv.slice(2), dependencies = {}) {
  const options = parseArgs(argv);
  if (options.help) return { help: usage() };
  const configPath = path.resolve(options.config);
  const config = (!options.configExplicit && !fs.existsSync(configPath) && configPath === path.resolve(DEFAULT_CONFIG) && !fs.existsSync(QUARANTINED_CONFIG))
    ? {}
    : JSON.parse(fs.readFileSync(configPath, 'utf8'));
  const inputPath = path.resolve(options.inputExplicit ? options.input : (dependencies.defaultInput || options.input));
  const trackerSource = {
    requested: options.includeTracker,
    path: inputPath,
    loaded: false,
    rowCount: 0,
    reason: options.includeTracker ? null : 'disabled',
  };
  let rows = [];
  if (options.includeTracker && fs.existsSync(inputPath)) {
    rows = parseCsv(fs.readFileSync(inputPath, 'utf8'));
    trackerSource.loaded = true;
    trackerSource.rowCount = rows.length;
  } else if (options.includeTracker && options.inputExplicit) {
    throw new Error(`Acquisition tracker not found: ${inputPath}`);
  } else if (options.includeTracker) {
    trackerSource.reason = 'default_tracker_missing';
  }
  const plan = buildSearchPlan({ rows, config, options });
  plan.trackerSource = trackerSource;
  if (!options.execute) return { mode: 'dry_run', plan };
  const report = executeSearchPlan(plan, { perPage: options.perPage, ...dependencies });
  return { mode: 'executed', report, files: writeReport(report, options.output) };
}

if (!module.parent) {
  try {
    const result = runCli();
    if (result.help) process.stdout.write(result.help);
    else process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  }
}

module.exports = {
  buildSearchPlan,
  creditDelta,
  executeSearchPlan,
  parseArgs,
  parseCsv,
  parseCsvLine,
  renderMarkdown,
  runCli,
  sanitizeCandidate,
  scoreOrganizationCandidate,
  suppressDuplicateOutreach,
  knownTargetIdentityMatches,
};
