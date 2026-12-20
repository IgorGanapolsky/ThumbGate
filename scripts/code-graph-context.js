'use strict';
/**
 * Local code-graph context retrieval — $0 SpannerCG pattern.
 * Google (Dec 19 2026): graph queries vs multi-turn file scans =
 * up to 50% fewer tokens, 65% fewer tool calls (their benchmark, Reported).
 * Here: deterministic symbol/import/call graph in-process, no DB, no spend.
 * Agents ask for a symbol; get definition slice + callers + blast radius
 * under a token budget instead of reading whole files repeatedly.
 */
const path = require('path');

const estimateTokens = (text) => Math.ceil(String(text || '').length / 4);

function parseFile(filePath, source) {
  const lines = String(source).split('\n');
  const symbols = []; const imports = [];
  lines.forEach((line, i) => {
    let m;
    if ((m = line.match(/require\(['"]([^'"]+)['"]\)/)) || (m = line.match(/from\s+['"]([^'"]+)['"]/))) imports.push(m[1]);
    if ((m = line.match(/^(?:async\s+)?function\s+([A-Za-z_$][\w$]*)/))) symbols.push({ name: m[1], kind: 'function', file: filePath, line: i + 1 });
    else if ((m = line.match(/^class\s+([A-Za-z_$][\w$]*)/))) symbols.push({ name: m[1], kind: 'class', file: filePath, line: i + 1 });
    else if ((m = line.match(/^(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?\(/))) symbols.push({ name: m[1], kind: 'function', file: filePath, line: i + 1 });
    else if ((m = line.match(/exports\.([A-Za-z_$][\w$]*)\s*=/))) symbols.push({ name: m[1], kind: 'export', file: filePath, line: i + 1 });
  });
  return { file: filePath, lines, symbols, imports, tokens: estimateTokens(source) };
}

function buildGraph(files) { // files: {path: source}
  const parsed = Object.entries(files).map(([p, s]) => parseFile(p, s));
  const bySymbol = new Map(); const byFile = new Map();
  for (const f of parsed) { byFile.set(f.file, f); for (const s of f.symbols) { if (!bySymbol.has(s.name)) bySymbol.set(s.name, []); bySymbol.get(s.name).push(s); } }
  const edges = []; // {from:file,to:file,type:import|call,symbol?}
  const resolve = (from, spec) => {
    if (!spec.startsWith('.')) return null;
    const base = path.posix.normalize(path.posix.join(path.posix.dirname(from), spec));
    return [base, base + '.js', base + '/index.js'].find((c) => byFile.has(c)) || null;
  };
  for (const f of parsed) {
    for (const spec of f.imports) { const to = resolve(f.file, spec); if (to) edges.push({ from: f.file, to, type: 'import' }); }
    const text = f.lines.join('\n');
    for (const [name, defs] of bySymbol) {
      if (new RegExp(`\\b${name}\\s*\\(`).test(text)) for (const d of defs) if (d.file !== f.file) edges.push({ from: f.file, to: d.file, type: 'call', symbol: name });
    }
  }
  return { parsed, bySymbol, byFile, edges };
}

function sliceAround(graph, sym, contextLines = 12) {
  const f = graph.byFile.get(sym.file); if (!f) return '';
  const start = Math.max(0, sym.line - 1); const end = Math.min(f.lines.length, start + contextLines);
  return f.lines.slice(start, end).join('\n');
}

/** Minimal context for a symbol under token budget: definition first, then callers, then callees. */
function contextForSymbol(graph, name, { tokenBudget = 2000 } = {}) {
  const defs = graph.bySymbol.get(name) || [];
  if (!defs.length) return { found: false, name, slice: '', tokens: 0, callers: [], callees: [], note: 'Unknown symbol — do not guess; search graph first.' };
  const callers = [...new Set(graph.edges.filter((e) => e.type === 'call' && e.symbol === name).map((e) => e.from))];
  const defFiles = new Set(defs.map((d) => d.file));
  const callees = [...new Set(graph.edges.filter((e) => defFiles.has(e.from)).map((e) => e.to))];
  let slice = defs.map((d) => `// ${d.file}:${d.line} ${d.kind} ${d.name}\n${sliceAround(graph, d)}`).join('\n');
  const fullTokens = [...defFiles, ...callers].reduce((n, f) => n + (graph.byFile.get(f)?.tokens || 0), 0);
  if (estimateTokens(slice) > tokenBudget) slice = slice.slice(0, tokenBudget * 4);
  const tokens = estimateTokens(slice);
  return { found: true, name, definitions: defs, callers, callees, slice, tokens, fullFileTokens: fullTokens,
    tokenSavingPct: fullTokens ? Math.round(100 * (1 - tokens / fullTokens)) : 0 };
}

/** Blast radius: files reachable within depth hops (reverse edges = who breaks). */
function blastRadius(graph, file, depth = 2) {
  const seen = new Set([file]); let frontier = [file];
  for (let d = 0; d < depth; d++) {
    const next = [];
    for (const e of graph.edges) if (frontier.includes(e.to) && !seen.has(e.from)) { seen.add(e.from); next.push(e.from); }
    frontier = next;
  }
  seen.delete(file);
  return { file, depth, impacted: [...seen], tests: [...seen].filter((f) => /test|spec/.test(f)) };
}

module.exports = { estimateTokens, parseFile, buildGraph, contextForSymbol, blastRadius };
