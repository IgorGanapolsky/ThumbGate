'use strict';

/**
 * Local code graph (zero dependencies, $0, local-first).
 *
 * Adapted from the Google Cloud "Spanner code graph" idea (Dec 18, 2026): index
 * file -> import/require edges and exported symbols once, then answer exact
 * 1-hop / 2-hop dependency and caller (blast-radius) queries instead of letting
 * a coding agent grep or read whole directories. No database, no network, no
 * paid service: the graph is plain JSON built from the working tree.
 *
 * CLI:
 *   node scripts/local-code-graph.js build [--root .] [--dirs scripts,src] [--out .thumbgate/local-code-graph.json]
 *   node scripts/local-code-graph.js query <file> [--hops 2] [--root .] [--json]
 *   node scripts/local-code-graph.js savings [--root .] [--hops 2] [--targets a.js,b.js]
 */

const fs = require('node:fs');
const path = require('node:path');

const DEFAULT_DIRS = ['scripts', 'src', 'bin', 'hooks', 'adapters', 'tests'];
const CODE_EXT = new Set(['.js', '.cjs', '.mjs', '.ts', '.tsx', '.jsx']);
const RESOLVE_EXT = ['', '.js', '.cjs', '.mjs', '.ts', '.tsx', '.jsx', '.json'];
const SKIP_DIRS = new Set(['node_modules', '.git', 'vendor', 'dist', 'coverage', 'graphify-out']);
const BYTES_PER_TOKEN = 4; // ~4 chars/token estimate; ratios are also reported on bytes

function toPosix(p) {
  return p.split(path.sep).join('/');
}

function listCodeFiles(root, dirs = DEFAULT_DIRS) {
  const out = [];
  const walk = (abs) => {
    let entries;
    try { entries = fs.readdirSync(abs, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (e.isDirectory()) {
        if (!SKIP_DIRS.has(e.name)) walk(path.join(abs, e.name));
      } else if (e.isFile() && CODE_EXT.has(path.extname(e.name))) {
        out.push(toPosix(path.relative(root, path.join(abs, e.name))));
      }
    }
  };
  for (const d of dirs) walk(path.join(root, d));
  return out.sort();
}

// Blank out comments while preserving offsets/newlines so line numbers stay valid.
function stripComments(src) {
  let out = '';
  let i = 0;
  const n = src.length;
  let state = 'code';
  while (i < n) {
    const c = src[i];
    const d = src[i + 1];
    if (state === 'code') {
      if (c === '/' && d === '/') { state = 'line'; out += '  '; i += 2; continue; }
      if (c === '/' && d === '*') { state = 'block'; out += '  '; i += 2; continue; }
      if (c === "'") state = 'sq';
      else if (c === '"') state = 'dq';
      else if (c === '`') state = 'tq';
      out += c; i += 1; continue;
    }
    if (state === 'line') {
      if (c === '\n') { state = 'code'; out += c; } else out += ' ';
      i += 1; continue;
    }
    if (state === 'block') {
      if (c === '*' && d === '/') { state = 'code'; out += '  '; i += 2; continue; }
      out += c === '\n' ? '\n' : ' '; i += 1; continue;
    }
    // inside a string
    if (c === '\\') { out += c + (d === undefined ? '' : d); i += 2; continue; }
    if ((state === 'sq' && c === "'") || (state === 'dq' && c === '"') || (state === 'tq' && c === '`')) state = 'code';
    else if ((state === 'sq' || state === 'dq') && c === '\n') state = 'code';
    out += c; i += 1;
  }
  return out;
}

function lineOf(src, index) {
  let line = 1;
  for (let i = 0; i < index; i += 1) if (src.charCodeAt(i) === 10) line += 1;
  return line;
}

const LITERAL_LOAD = /\b(?:require|import)\s*\(\s*(['"])([^'"\n]+)\1\s*\)|\bimport\s*\(\s*`([^'"`$\n]+)`\s*\)/g;
const STATIC_IMPORT = /(?:^|[;\n])\s*(?:import|export)\b[^;'"]*?\bfrom\s*(['"])([^'"\n]+)\1|(?:^|[;\n])\s*import\s*(['"])([^'"\n]+)\3/g;
const JOIN_LOAD = /\brequire\s*\(\s*(?:path\s*\.\s*)?(?:join|resolve)\s*\(([^()]*)\)\s*\)/g;

function extractLoads(clean) {
  const loads = [];
  let m;
  LITERAL_LOAD.lastIndex = 0;
  while ((m = LITERAL_LOAD.exec(clean))) {
    loads.push({ spec: m[2] !== undefined ? m[2] : m[3], kind: 'literal', index: m.index });
  }
  STATIC_IMPORT.lastIndex = 0;
  while ((m = STATIC_IMPORT.exec(clean))) {
    loads.push({ spec: m[2] !== undefined ? m[2] : m[4], kind: 'esm', index: m.index });
  }
  JOIN_LOAD.lastIndex = 0;
  while ((m = JOIN_LOAD.exec(clean))) {
    const args = m[1];
    const parts = [];
    const re = /(['"])([^'"\n]*)\1/g;
    let a;
    while ((a = re.exec(args))) parts.push(a[2]);
    if (parts.length === 0) continue;
    const first = args.trim().split(',')[0].trim();
    const base = first === '__dirname' ? 'dir' : 'root';
    loads.push({ spec: parts.join('/'), kind: 'join', base, index: m.index });
  }
  return loads.sort((x, y) => x.index - y.index);
}

function resolveTarget(root, fromFile, load, fileSet) {
  if (load.kind !== 'join' && !load.spec.startsWith('.') && !load.spec.startsWith('/')) return { external: load.spec };
  if (load.kind !== 'join' && load.spec.startsWith('/')) return { unresolved: load.spec };
  const baseAbs = (load.kind === 'join' && load.base === 'root') ? root : path.dirname(path.join(root, fromFile));
  const target = path.resolve(baseAbs, load.spec);
  const candidates = [];
  for (const ext of RESOLVE_EXT) candidates.push(target + ext);
  for (const ext of RESOLVE_EXT.slice(1)) candidates.push(path.join(target, 'index' + ext));
  for (const c of candidates) {
    const rel = toPosix(path.relative(root, c));
    if (fileSet.has(rel)) return { file: rel };
    try { if (fs.statSync(c).isFile()) return { file: rel, outsideIndex: true }; } catch { /* next */ }
  }
  return { unresolved: load.spec };
}

const SYMBOL_PATTERNS = [
  { kind: 'function', re: /(?:^|\n)\s*(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)\s*\(/g },
  { kind: 'class', re: /(?:^|\n)\s*class\s+([A-Za-z_$][\w$]*)/g },
  { kind: 'const', re: /(?:^|\n)\s*(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:function\b|\(|[A-Za-z_$][\w$]*\s*=>)/g },
];

function extractSymbols(clean) {
  const symbols = [];
  for (const { kind, re } of SYMBOL_PATTERNS) {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(clean))) symbols.push({ name: m[1], kind, line: lineOf(clean, m.index + (m[0].startsWith('\n') ? 1 : 0)) });
  }
  const exported = new Set();
  const block = /module\.exports\s*=\s*\{([\s\S]*?)\}/g;
  let b;
  while ((b = block.exec(clean))) {
    for (const piece of b[1].split(',')) {
      const name = piece.split(':')[0].trim().replace(/^\.\.\./, '');
      if (/^[A-Za-z_$][\w$]*$/.test(name)) exported.add(name);
    }
  }
  const single = /(?:module\.)?exports\.([A-Za-z_$][\w$]*)\s*=/g;
  while ((b = single.exec(clean))) exported.add(b[1]);
  const esm = /(?:^|\n)\s*export\s+(?:async\s+)?(?:function\s*\*?|class|const|let|var)\s+([A-Za-z_$][\w$]*)/g;
  while ((b = esm.exec(clean))) exported.add(b[1]);
  const esmList = /(?:^|\n)\s*export\s*\{([^}]*)\}/g;
  while ((b = esmList.exec(clean))) {
    for (const piece of b[1].split(',')) {
      const name = piece.trim().split(/\s+as\s+/).pop();
      if (/^[A-Za-z_$][\w$]*$/.test(name)) exported.add(name);
    }
  }
  const seen = new Set();
  return symbols
    .filter((s) => (seen.has(s.name) ? false : (seen.add(s.name), true)))
    .map((s) => ({ ...s, exported: exported.has(s.name) }))
    .sort((x, y) => x.line - y.line);
}

function buildGraph(options = {}) {
  const root = path.resolve(options.root || process.cwd());
  const dirs = options.dirs || DEFAULT_DIRS;
  const files = listCodeFiles(root, dirs);
  const fileSet = new Set(files);
  const nodes = {};
  const edges = [];
  const reverse = {};
  for (const f of files) {
    const raw = fs.readFileSync(path.join(root, f), 'utf8');
    const clean = stripComments(raw);
    const deps = new Set();
    const external = new Set();
    const unresolved = new Set();
    for (const load of extractLoads(clean)) {
      const r = resolveTarget(root, f, load, fileSet);
      if (r.file && r.file !== f) deps.add(r.file);
      else if (r.external) external.add(r.external.replace(/^node:/, ''));
      else if (r.unresolved) unresolved.add(r.unresolved);
    }
    nodes[f] = {
      bytes: Buffer.byteLength(raw),
      lines: raw.split('\n').length,
      deps: [...deps].sort(),
      external: [...external].sort(),
      unresolved: [...unresolved].sort(),
      symbols: extractSymbols(clean),
    };
    for (const d of deps) {
      edges.push([f, d]);
      (reverse[d] ||= []).push(f);
    }
  }
  for (const k of Object.keys(reverse)) reverse[k].sort();
  return { version: 1, root, dirs, files, nodes, edges, reverse };
}

function bfs(start, next, hops) {
  const levels = [];
  const seen = new Set([start]);
  let frontier = [start];
  for (let h = 1; h <= hops; h += 1) {
    const level = [];
    for (const f of frontier) for (const n of next(f)) if (!seen.has(n)) { seen.add(n); level.push(n); }
    level.sort();
    levels.push(level);
    frontier = level;
  }
  return levels;
}

function normalizeTarget(graph, target) {
  const t = toPosix(String(target || '')).replace(/^\.\//, '');
  if (graph.nodes[t]) return t;
  const hits = graph.files.filter((f) => path.posix.basename(f) === t || path.posix.basename(f).replace(/\.[cm]?[jt]sx?$/, '') === t);
  if (hits.length === 1) return hits[0];
  throw new Error(hits.length ? `Ambiguous target ${target}: ${hits.join(', ')}` : `Unknown target ${target}`);
}

const isTest = (f) => /(^|\/)tests\//.test(f) || /\.test\.[cm]?js$/.test(f);

function neighborhood(graph, target, hops = 2) {
  const file = normalizeTarget(graph, target);
  const node = graph.nodes[file];
  const depLevels = bfs(file, (f) => (graph.nodes[f] ? graph.nodes[f].deps : []), hops);
  const callerLevels = bfs(file, (f) => graph.reverse[f] || [], hops);
  const all = new Set([file, ...depLevels.flat(), ...callerLevels.flat()]);
  const tests = [...new Set(callerLevels.flat())].filter(isTest).sort();
  return {
    target: file,
    hops,
    bytes: node.bytes,
    exports: node.symbols.filter((s) => s.exported).map((s) => `${s.name}@${s.line}`),
    dependencies: depLevels,
    callers: callerLevels,
    impactedTests: tests,
    neighborhoodFiles: [...all].sort(),
    neighborhoodBytes: [...all].reduce((sum, f) => sum + (graph.nodes[f] ? graph.nodes[f].bytes : 0), 0),
  };
}

function formatNeighborhood(nb) {
  const lines = [`${nb.target} (${nb.bytes} bytes, ${nb.hops}-hop neighborhood)`];
  lines.push(`exports: ${nb.exports.join(', ') || '(none detected)'}`);
  nb.dependencies.forEach((lvl, i) => lines.push(`deps hop ${i + 1} (${lvl.length}): ${lvl.join(', ') || '-'}`));
  nb.callers.forEach((lvl, i) => lines.push(`callers hop ${i + 1} (${lvl.length}): ${lvl.join(', ') || '-'}`));
  lines.push(`impacted tests: ${nb.impactedTests.join(', ') || '-'}`);
  lines.push(`neighborhood: ${nb.neighborhoodFiles.length} files, ${nb.neighborhoodBytes} bytes`);
  return lines.join('\n');
}

function scriptsCorpus(graph) {
  const files = graph.files.filter((f) => /^scripts\/[^/]+\.js$/.test(f));
  return { files, bytes: files.reduce((s, f) => s + graph.nodes[f].bytes, 0) };
}

// Token-savings benchmark.
// Brute force: an agent exploring with file reads loads every scripts/*.js file.
// Graph: the agent loads the compact neighborhood answer, then reads only the
// target and its direct (1-hop) dependencies and callers.
function measureSavings(graph, targets, hops = 2) {
  const corpus = scriptsCorpus(graph);
  const pct = (x) => Math.round((1 - x / corpus.bytes) * 1000) / 10;
  return targets.map((t) => {
    const nb = neighborhood(graph, t, hops);
    const answer = formatNeighborhood(nb);
    const oneHop = new Set([nb.target, ...(nb.dependencies[0] || []), ...(nb.callers[0] || [])]);
    const oneHopSourceBytes = [...oneHop].reduce((s, f) => s + (graph.nodes[f] ? graph.nodes[f].bytes : 0), 0);
    const graphBytes = Buffer.byteLength(answer) + oneHopSourceBytes;
    return {
      target: nb.target,
      bruteForceBytes: corpus.bytes,
      bruteForceFiles: corpus.files.length,
      answerBytes: Buffer.byteLength(answer),
      oneHopFiles: oneHop.size,
      oneHopSourceBytes,
      graphBytes,
      neighborhoodFiles: nb.neighborhoodFiles.length,
      neighborhoodBytes: nb.neighborhoodBytes,
      reductionPctAnswerOnly: pct(Buffer.byteLength(answer)),
      reductionPctGraphPlusOneHop: pct(graphBytes),
      reductionPctNeighborhoodSources: pct(nb.neighborhoodBytes),
      bruteForceTokensEst: Math.ceil(corpus.bytes / BYTES_PER_TOKEN),
      graphTokensEst: Math.ceil(graphBytes / BYTES_PER_TOKEN),
      neighborhood: nb,
    };
  });
}

function parseArgs(argv) {
  const opts = { _: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const v = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[(i += 1)] : true;
      opts[key] = v;
    } else opts._.push(a);
  }
  return opts;
}

function main(argv) {
  const [cmd = 'query', ...rest] = argv;
  const opts = parseArgs(rest);
  const root = path.resolve(typeof opts.root === 'string' ? opts.root : process.cwd());
  const dirs = typeof opts.dirs === 'string' ? opts.dirs.split(',').map((s) => s.trim()).filter(Boolean) : DEFAULT_DIRS;
  const hops = Number(opts.hops) > 0 ? Number(opts.hops) : 2;
  const graph = buildGraph({ root, dirs });
  if (cmd === 'build') {
    const out = path.resolve(root, typeof opts.out === 'string' ? opts.out : '.thumbgate/local-code-graph.json');
    fs.mkdirSync(path.dirname(out), { recursive: true });
    const { root: _r, ...serializable } = graph;
    fs.writeFileSync(out, JSON.stringify(serializable));
    process.stdout.write(`indexed ${graph.files.length} files, ${graph.edges.length} import edges -> ${toPosix(path.relative(root, out))}\n`);
    return 0;
  }
  if (cmd === 'query') {
    const target = opts._[0];
    if (!target) { process.stderr.write('usage: local-code-graph.js query <file> [--hops 2]\n'); return 2; }
    const nb = neighborhood(graph, target, hops);
    process.stdout.write((opts.json ? JSON.stringify(nb, null, 2) : formatNeighborhood(nb)) + '\n');
    return 0;
  }
  if (cmd === 'savings') {
    const targets = typeof opts.targets === 'string' ? opts.targets.split(',') : ['scripts/security-baseline.js'];
    const rows = measureSavings(graph, targets, hops).map(({ neighborhood: _nb, ...r }) => r);
    process.stdout.write(JSON.stringify(rows, null, 2) + '\n');
    return 0;
  }
  process.stderr.write(`unknown command ${cmd}\n`);
  return 2;
}

module.exports = { buildGraph, neighborhood, measureSavings, formatNeighborhood, stripComments, extractLoads, extractSymbols, listCodeFiles, DEFAULT_DIRS };

if (require.main === module) {
  try { process.exitCode = main(process.argv.slice(2)); } catch (err) { process.stderr.write(`${err.message}\n`); process.exitCode = 1; }
}
