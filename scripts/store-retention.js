#!/usr/bin/env node
'use strict';

// Store retention: `thumbgate compact`. The logs under ~/.thumbgate only grow, and a hook that has to look at them gets
// slower as they do (field report, 8 Dec 2026: an 11 GB store, 1,310 hook checks timed out). Nothing is deleted:
// everything older than the newest KEEP bytes of a log is moved, byte for byte, into archive/<log>.<time>.gz. The hash
// chain in audit-trail.jsonl and the self-trimming recent-commands.jsonl are never touched. Dry run unless --apply.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const { pipeline } = require('node:stream/promises');
const { spawn } = require('node:child_process');

const MIB = 1024 * 1024;
const COMPACTABLE = ['feedback-log.jsonl', 'memory-log.jsonl', 'diagnostic-log.jsonl', 'decision-journal.jsonl', 'gate-events-log.jsonl', 'lesson-injections.jsonl', 'hook-timing.jsonl', 'scorecard-history.jsonl'];
const DEFAULT_KEEP_BYTES = 32 * MIB;
const AUTO_TRIGGER_BYTES = 256 * MIB;
const ACTIVE_WITHIN_MS = 2000;
const AUTO_STAMP = 'retention-auto.json';

function storeDir(options = {}, env = process.env) {
  return options.dir || env.THUMBGATE_FEEDBACK_DIR || path.join(env.HOME || os.homedir(), '.thumbgate');
}

function sizeOf(file) { try { return fs.statSync(file).size; } catch { return 0; } }

/** What a run would do: for each compactable log over twice the keep size, the byte offset it would cut at. */
function plan(options = {}) {
  const dir = storeDir(options);
  const keepBytes = options.keepBytes > 0 ? options.keepBytes : DEFAULT_KEEP_BYTES;
  const items = [];
  let totalBytes = 0;
  for (const name of COMPACTABLE) {
    const file = path.join(dir, name);
    const size = sizeOf(file);
    totalBytes += size;
    if (size <= keepBytes * 2) continue;
    items.push({ name, file, size, cut: cutOffset(file, size, keepBytes) });
  }
  return { dir, keepBytes, totalBytes, items };
}

// The first line start at or after size - keepBytes, so the kept part begins on a whole line.
function cutOffset(file, size, keepBytes) {
  const start = size - keepBytes;
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.alloc(64 * 1024);
    let pos = start - 1;
    while (pos < size) {
      const n = fs.readSync(fd, buf, 0, buf.length, pos);
      if (n <= 0) break;
      const i = buf.indexOf(0x0a, 0);
      if (i >= 0 && i < n) return pos + i + 1;
      pos += n;
    }
    return size;
  } finally { fs.closeSync(fd); }
}

async function copyRange(from, to, start, end, extra) {
  if (end <= start) { fs.writeFileSync(to, ''); return; }
  await pipeline(fs.createReadStream(from, { start, end: end - 1 }), ...(extra || []), fs.createWriteStream(to, { mode: 0o600 }));
}

// Replacing a log that hooks keep appending to must not lose a line. The live file is first renamed away, so every later
// append lands in a fresh file; the kept part is built beside it, and is put back with a hard link, which fails instead
// of overwriting when a writer has already created the fresh file. In that case the late lines are folded in behind the
// kept part and the link is tried again. Nothing is read whole: the kept part is streamed and late lines are small.
async function compactOne(item, dir, now, hooks = {}) {
  const { file, name } = item;
  const stat0 = fs.statSync(file);
  if (now - stat0.mtimeMs < ACTIVE_WITHIN_MS) return { name, skipped: 'written to just now' };
  const stage = `${file}.compacting`;
  if (fs.existsSync(stage)) return { name, skipped: 'an earlier compaction left a .compacting file; nothing was changed' };
  const archiveDir = path.join(dir, 'archive');
  fs.mkdirSync(archiveDir, { recursive: true, mode: 0o700 });
  const stamp = new Date(now).toISOString().replace(/[:.]/g, '-');
  const archive = path.join(archiveDir, `${name}.${stamp}.gz`);
  const kept = `${file}.kept`;
  fs.renameSync(file, stage);
  try {
    // A writer that opened the old file just before the rename finishes within a moment; settle before measuring.
    await new Promise((resolve) => setTimeout(resolve, 50));
    const size = fs.statSync(stage).size;
    const cut = Math.min(item.cut, size);
    await copyRange(stage, archive, 0, cut, [zlib.createGzip({ level: 6 })]);
    await copyRange(stage, kept, cut, size);
    if (hooks.afterRename) hooks.afterRename(file);
    for (let attempt = 0; attempt < 6; attempt += 1) {
      try {
        fs.linkSync(kept, file);
        fs.rmSync(kept, { force: true });
        fs.rmSync(stage, { force: true });
        return { name, archived: archive, archivedBytes: cut, keptBytes: size - cut };
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
        const late = `${file}.late`;
        fs.renameSync(file, late);
        await new Promise((resolve) => setTimeout(resolve, 20));
        fs.appendFileSync(kept, fs.readFileSync(late));
        fs.rmSync(late, { force: true });
      }
    }
    // Could not win the race six times: append rather than lose anything (order within the file is the only cost).
    fs.appendFileSync(file, fs.readFileSync(kept));
    fs.rmSync(kept, { force: true });
    fs.rmSync(stage, { force: true });
    return { name, archived: archive, archivedBytes: cut, keptBytes: size - cut, note: 'kept part appended after newer lines' };
  } catch (error) {
    // Put the original back: if a fresh file exists its lines go behind the original ones' file as an append.
    try {
      if (!fs.existsSync(file)) fs.renameSync(stage, file);
      else { fs.appendFileSync(file, fs.readFileSync(stage)); fs.rmSync(stage, { force: true }); }
      fs.rmSync(kept, { force: true });
    } catch { /* leave .compacting in place; a later run reports it and no data is deleted */ }
    throw error;
  }
}

/** Archive the old part of every oversized log. Without apply it only reports. */
async function run(options = {}) {
  const p = plan(options);
  const report = { dir: p.dir, keepBytes: p.keepBytes, totalBytes: p.totalBytes, apply: Boolean(options.apply), files: [] };
  for (const item of p.items) {
    if (!options.apply) { report.files.push({ name: item.name, size: item.size, wouldArchiveBytes: item.cut }); continue; }
    try { report.files.push(await compactOne(item, p.dir, Date.now(), options.hooks)); } catch (error) { report.files.push({ name: item.name, error: String(error.message || error) }); }
  }
  return report;
}

function format(report) {
  const mb = (n) => `${(n / MIB).toFixed(1)} MiB`;
  const lines = [`ThumbGate store: ${mb(report.totalBytes)} in ${report.dir}`];
  if (!report.files.length) lines.push('  Nothing to compact: no log is over twice the keep size.');
  for (const f of report.files) {
    if (f.error) lines.push(`  ${f.name}: failed (${f.error})`);
    else if (f.skipped) lines.push(`  ${f.name}: skipped, ${f.skipped}`);
    else if (f.archived) lines.push(`  ${f.name}: archived ${mb(f.archivedBytes)} to ${path.relative(report.dir, f.archived)}, kept ${mb(f.keptBytes)}`);
    else lines.push(`  ${f.name}: ${mb(f.size)}, would archive ${mb(f.wouldArchiveBytes)}`);
  }
  if (!report.apply && report.files.length) lines.push('  Dry run. Run `thumbgate compact --apply` to archive (nothing is deleted).');
  return lines.join('\n');
}

/**
 * Called from the hook path: one stat of a stamp file, and only when the store is big and a day has passed, a detached
 * `thumbgate compact --apply` that the hook does not wait for. Returns true when it started one.
 */
function maybeAutoCompact(options = {}, env = process.env) {
  try {
    if (env.THUMBGATE_AUTO_COMPACT === '0') return false;
    const dir = storeDir(options, env);
    const stampFile = path.join(dir, AUTO_STAMP);
    let last = 0;
    try { last = JSON.parse(fs.readFileSync(stampFile, 'utf8')).at || 0; } catch { last = 0; }
    if (Date.now() - last < 24 * 3600 * 1000) return false;
    const trigger = options.triggerBytes > 0 ? options.triggerBytes : AUTO_TRIGGER_BYTES;
    let total = 0;
    for (const name of COMPACTABLE) total += sizeOf(path.join(dir, name));
    if (total <= trigger) return false;
    fs.writeFileSync(stampFile, JSON.stringify({ at: Date.now(), totalBytes: total }), { mode: 0o600 });
    const child = spawn(process.execPath, [__filename, '--apply', `--dir=${dir}`], { detached: true, stdio: 'ignore', env: { ...env, THUMBGATE_AUTO_COMPACT: '0' } });
    child.unref();
    return true;
  } catch { return false; }
}

async function main(argv = process.argv.slice(2)) {
  const arg = (name) => { const hit = argv.find((a) => a.startsWith(`--${name}=`)); return hit ? hit.slice(name.length + 3) : undefined; };
  const keepMb = Number(arg('keep-mb'));
  const report = await run({ apply: argv.includes('--apply'), dir: arg('dir'), keepBytes: keepMb > 0 ? keepMb * MIB : undefined });
  console.log(argv.includes('--json') ? JSON.stringify(report, null, 2) : format(report));
  return report.files.some((f) => f.error) ? 1 : 0;
}

if (require.main === module) main().then((code) => { process.exitCode = code; });

module.exports = { COMPACTABLE, DEFAULT_KEEP_BYTES, plan, run, format, main, maybeAutoCompact };
