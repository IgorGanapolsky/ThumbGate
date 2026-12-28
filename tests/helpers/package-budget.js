'use strict';
// Package size budget = base.json + the sum of every receipt in receipts/.
//
// Why: the npm tarball file-count and unpacked-size ceilings used to be literal
// numbers edited by every PR that shipped a file, in three test files. Any two
// concurrent PRs edited the same lines (a textual conflict), and after a merge
// the sum of two correct bumps was missing (a red main). Now a PR adds ONE new
// receipt file (a unique path, so it never conflicts) and budgets add up.
//
// The check still bites: growth with no receipt fails the tests, a receipt is
// capped (MAX_RECEIPT_*) so large jumps need a reviewed edit of base.json, and
// `fold` re-baselines to the measured size, which removes any accumulated slack.
//
// CLI: node tests/helpers/package-budget.js status | receipt --reason "..." | fold
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..', '..');
const DEFAULT_DIR = path.join(ROOT, 'tests', 'package-budget');
const MAX_RECEIPT_FILES = 25;
const MAX_RECEIPT_BYTES = 250000;
const MIN_REASON_CHARS = 20;

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function requireInt(value, label, file, { min = -Infinity } = {}) {
  if (!Number.isInteger(value) || value < min) {
    throw new Error(`${file}: ${label} must be an integer${min > -Infinity ? ` >= ${min}` : ''}, got ${JSON.stringify(value)}`);
  }
  return value;
}

function loadReceipt(file) {
  const receipt = readJson(file);
  requireInt(receipt.files, 'files', file);
  requireInt(receipt.bytes, 'bytes', file);
  if (typeof receipt.reason !== 'string' || receipt.reason.trim().length < MIN_REASON_CHARS) {
    throw new Error(`${file}: reason must say what shipped and why (at least ${MIN_REASON_CHARS} characters)`);
  }
  if (Math.abs(receipt.files) > MAX_RECEIPT_FILES || Math.abs(receipt.bytes) > MAX_RECEIPT_BYTES) {
    throw new Error(`${file}: one receipt may move the budget by at most ${MAX_RECEIPT_FILES} files and ${MAX_RECEIPT_BYTES} bytes; ask for a reviewed edit of base.json instead`);
  }
  return receipt;
}

function loadBudget(dir = DEFAULT_DIR) {
  const baseFile = path.join(dir, 'base.json');
  const base = readJson(baseFile);
  requireInt(base.files, 'files', baseFile, { min: 1 });
  requireInt(base.unpackedBytes, 'unpackedBytes', baseFile, { min: 1 });
  const receiptDir = path.join(dir, 'receipts');
  const names = fs.existsSync(receiptDir)
    ? fs.readdirSync(receiptDir).filter((name) => name.endsWith('.json')).sort()
    : [];
  // Receipts a fold already counted into base.json stay ignored even if their file removal failed.
  const folded = new Set(Array.isArray(base.foldedReceipts) ? base.foldedReceipts : []);
  const receipts = names.filter((name) => !folded.has(name)).map((name) => ({ ...loadReceipt(path.join(receiptDir, name)), name }));
  return {
    base,
    receipts,
    files: base.files + receipts.reduce((sum, r) => sum + r.files, 0),
    bytes: base.unpackedBytes + receipts.reduce((sum, r) => sum + r.bytes, 0),
  };
}

function measurePackage(cwd = ROOT) {
  const out = execFileSync('npm', ['pack', '--dry-run', '--json', '--ignore-scripts'], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  const parsed = JSON.parse(out);
  // npm 11 and earlier print an array; npm 12 prints an object keyed by package name.
  const entry = Array.isArray(parsed) ? parsed[0] : Object.values(parsed)[0];
  return { files: entry.files.length, bytes: entry.unpackedSize };
}

// Growth this branch's budget files already cover: the budget now (base + receipts) minus the
// budget at the merge-base. This counts the branch's own receipts and any branch-local fold once.
function coveredByBranchBudget(dir, budget) {
  const git = (args) => execFileSync('git', args, { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const sha = git(['merge-base', 'HEAD', 'origin/main']);
  const rel = path.relative(ROOT, dir).split(path.sep).join('/');
  const show = (file) => JSON.parse(git(['show', `${sha}:${rel}/${file}`]));
  // The PR that introduces this system has no base at its merge-base: only its receipts count then.
  let base;
  try { base = show('base.json'); } catch { base = { files: budget.base.files, unpackedBytes: budget.base.unpackedBytes, foldedOn: budget.base.foldedOn, foldCount: budget.base.foldCount, foldedReceipts: budget.base.foldedReceipts }; }
  let files = base.files;
  let bytes = base.unpackedBytes;
  const foldedAtBase = new Set((base.foldedReceipts || []).map((name) => path.basename(String(name))));
  const listed = git(['ls-tree', '-r', '--name-only', sha, '--', `${rel}/receipts`]).split('\n').filter((f) => f.endsWith('.json'));
  const present = new Set(budget.receipts.map((r) => r.name));
  let receiptRemoved = false;
  for (const f of listed) {
    if (foldedAtBase.has(path.basename(f))) continue;
    if (!present.has(path.basename(f))) receiptRemoved = true; // a fold (or a manual delete) removed it
    const r = JSON.parse(git(['show', `${sha}:${f}`]));
    files += r.files;
    bytes += r.bytes;
  }
  // A fold on this branch changed base.json. Receipts added afterwards cannot be told apart from
  // slack the fold removed, so automatic receipts stay off for the rest of the branch.
  // Totals alone can match after a fold, so also compare the fold markers a fold always rewrites.
  const markers = (b) => JSON.stringify([b.foldedOn || null, Number(b.foldCount) || 0, [...(b.foldedReceipts || [])].map((n) => path.basename(String(n))).sort()]);
  const foldedOnBranch = budget.base.files !== base.files || budget.base.unpackedBytes !== base.unpackedBytes
    || markers(budget.base) !== markers(base) || receiptRemoved;
  return { files: budget.files - files, bytes: budget.bytes - bytes, foldedOnBranch };
}

function measureAtMergeBase() {
  const git = (args, cwd = ROOT) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const sha = git(['merge-base', 'HEAD', 'origin/main']);
  const tmp = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'pkg-base-'));
  try {
    git(['worktree', 'add', '--detach', tmp, sha]);
    return measurePackage(tmp);
  } finally {
    try { git(['worktree', 'remove', '--force', tmp]); } catch { /* temp dir is removed below */ }
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

function addMessage(kind, actual, limit) {
  return `${kind}: ${actual} against a budget of ${limit}. If this growth is intended, run `
    + '`node tests/helpers/package-budget.js receipt --reason "<what shipped and why>"` (it measures only this branch growth since its merge-base with origin/main, minus receipts the branch already added) and commit the new '
    + 'file under tests/package-budget/receipts/ (do not edit base.json or any other PR\'s receipt).';
}

function slug(text) {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'growth';
}

function cli(argv, dir = DEFAULT_DIR) {
  const [command, ...rest] = argv;
  const budget = loadBudget(dir);
  const used = measurePackage();
  if (command === 'status' || !command) {
    console.log(JSON.stringify({ used, budget: { files: budget.files, bytes: budget.bytes }, slack: { files: budget.files - used.files, bytes: budget.bytes - used.bytes }, receipts: budget.receipts.length }, null, 2));
    return 0;
  }
  if (command === 'receipt') {
    const at = rest.indexOf('--reason');
    const reason = at >= 0 ? rest[at + 1] : '';
    // The receipt records THIS branch's own growth: package at HEAD minus package at the
    // merge-base with origin/main. (A deficit against the shared budget would reuse slack
    // that a concurrent PR also counts on.) Explicit --files/--bytes override the measurement.
    const flag = (name) => {
      const i = rest.indexOf(name);
      return i >= 0 ? Number(rest[i + 1]) : null;
    };
    let files = flag('--files');
    let bytes = flag('--bytes');
    if (files === null || bytes === null) {
      const before = measureAtMergeBase();
      const covered = coveredByBranchBudget(dir, budget);
      if (covered.foldedOnBranch || covered.files < 0 || covered.bytes < 0) {
        // A branch-local fold removed slack. Measuring growth now would either grant that slack back
        // or hide receipts added after it, so automatic receipts stop; pass --files and --bytes.
        console.error('This branch folded the budget; automatic receipts are off. Pass --files N --bytes N explicitly.');
        return 1;
      }
      if (files === null) files = used.files - before.files - covered.files;
      if (bytes === null) bytes = used.bytes - before.bytes - covered.bytes;
    }
    if (files <= 0 && bytes <= 0) {
      console.log('This branch does not grow the package; no receipt needed.');
      return 0;
    }
    const receipt = { files, bytes, reason: reason || '' };
    fs.mkdirSync(path.join(dir, 'receipts'), { recursive: true });
    let file;
    for (let attempt = 0; ; attempt += 1) {
      const name = `${new Date().toISOString().slice(0, 10)}-${slug(reason)}-${Math.random().toString(16).slice(2, 6)}.json`;
      file = path.join(dir, 'receipts', name);
      try {
        fs.writeFileSync(file, `${JSON.stringify(receipt, null, 2)}\n`, { flag: 'wx' }); // never overwrite an existing receipt
        break;
      } catch (error) {
        if (error.code !== 'EEXIST' || attempt >= 20) throw error;
      }
    }
    try {
      loadReceipt(file);
    } catch (error) {
      fs.rmSync(file);
      console.error(error.message);
      return 1;
    }
    console.log(`wrote ${path.relative(ROOT, file)}`);
    return 0;
  }
  if (command === 'fold') {
    // base.json names the receipts it now counts, so a failed deletion below cannot count them twice
    // (receipts may be negative, so deleting first would not fail closed either).
    // Receipts a failed earlier fold left on disk stay listed (and get deleted now) so a retry cannot recount them.
    const receiptDir = path.join(dir, 'receipts');
    const leftover = (budget.base.foldedReceipts || []).map((name) => path.basename(String(name))).filter((name) => fs.existsSync(path.join(receiptDir, name)));
    const base = { ...budget.base, files: used.files, unpackedBytes: used.bytes, foldedOn: new Date().toISOString().slice(0, 10), foldCount: (Number(budget.base.foldCount) || 0) + 1, foldedReceipts: [...new Set([...leftover, ...budget.receipts.map((r) => r.name)])] };
    fs.writeFileSync(path.join(dir, 'base.json'), `${JSON.stringify(base, null, 2)}\n`);
    for (const name of new Set([...leftover, ...budget.receipts.map((r) => r.name)])) fs.rmSync(path.join(receiptDir, name));
    console.log(`folded ${budget.receipts.length} receipts into base: ${used.files} files, ${used.bytes} bytes`);
    return 0;
  }
  console.error('usage: package-budget.js status | receipt --reason "..." | fold');
  return 2;
}

module.exports = { cli, loadBudget, loadReceipt, measurePackage, addMessage, MAX_RECEIPT_FILES, MAX_RECEIPT_BYTES, MIN_REASON_CHARS };

if (require.main === module) process.exit(cli(process.argv.slice(2)));
