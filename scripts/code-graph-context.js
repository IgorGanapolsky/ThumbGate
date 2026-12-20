'use strict';
// In-memory lexical index for a caller-supplied set of sources.
// See docs/CODE-GRAPH-CONTEXT.md for the retrieval and measurement limits.
const path = require('path');

const estimateTokens = (text) => Math.ceil(String(text || '').length / 4);

function parseFile(filePath, source) {
  const lines = String(source).split('\n');
  const symbols = []; const imports = [];
  lines.forEach((line, i) => {
    let m;
    if ((m = line.match(/require(?:\.resolve)?\(\s*['"]([^'"]+)['"]\)/)) || (m = line.match(/from\s+['"]([^'"]+)['"]/))) imports.push(m[1]);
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
    // A literal require.resolve also establishes a file dependency, even when
    // require() takes a variable. This lexical index does not resolve aliases.
    const imported = new Set(f.imports.map(spec => resolve(f.file, spec)).filter(Boolean));
    for (const to of imported) edges.push({ from: f.file, to, type: 'import' });
    const text = f.lines.join('\n').replace(/^(?:async\s+)?function\s+[\w$]+/gm, '')
      .replace(/^[ \t]*\/\/.*$/gm, '');
    // Scan the file once per reference pattern, independent of the symbol count.
    const calls = new Set();
    for (const match of text.matchAll(/(?<![\w$.])([A-Za-z_$][\w$]*)\s*(?=\()/g)) calls.add(match[1]);
    for (const match of text.matchAll(/\.map\(\s*([A-Za-z_$][\w$]*)\s*[,)]/g)) calls.add(match[1]);
    for (const name of calls) {
      const defs = bySymbol.get(name);
      if (!defs) continue;
      // Prefer the local declaration or one unambiguous imported definition.
      const locations = [...new Set(defs.map(d => d.file))];
      const candidates = locations.length === 1 ? locations : locations.filter(file => imported.has(file));
      const to = locations.includes(f.file) ? f.file : candidates.length === 1 ? candidates[0] : null;
      if (to) edges.push({ from: f.file, to, type: 'call', symbol: name });
    }
  }
  return { parsed, bySymbol, byFile, edges };
}

// Prefer a full top-level block with a column-zero closing brace. This is a
// formatting heuristic, not an AST. Flag fallback windows for source review.
function excerpt(graph, sym) {
  const { lines, symbols } = graph.byFile.get(sym.file);
  const start = sym.line - 1;
  const limit = (symbols.find(next => next.line > sym.line)?.line ?? lines.length + 1) - 1;
  if (/\{.*\};?\s*$/.test(lines[start])) return { text: lines[start] };
  if (/\{\s*(?:\/\/.*)?$/.test(lines[start])) {
    for (let i = start + 1; i < limit; i++) {
      if (/^};?\s*(?:\/\/.*)?$/.test(lines[i])) return { text: lines.slice(start, i + 1).join('\n') };
    }
  }
  return { text: lines.slice(start, Math.min(limit, start + 12)).join('\n'), uncertain: true };
}

/** Character-based estimates only. Inspect source on truncation or uncertain boundaries. */
function contextForSymbol(graph, name, { tokenBudget = 2000 } = {}) {
  const defs = graph.bySymbol.get(name) || [];
  if (!defs.length) return { found: false, truncated: false, boundaryUnknown: false, name, slice: '', tokens: 0, callers: [], callees: [], note: 'Unknown symbol — do not guess; search graph first.' };
  const callers = [...new Set(graph.edges.filter((e) => e.type === 'call' && e.symbol === name).map((e) => e.from))];
  const defFiles = new Set(defs.map((d) => d.file));
  const callees = [...new Set(graph.edges.filter((e) => e.from !== e.to && defFiles.has(e.from)).map((e) => e.to))];
  const parts = defs.map(d => excerpt(graph, d));
  const boundaryUnknown = parts.some(part => part.uncertain);
  let slice = defs.map((d, i) => `// ${d.file}:${d.line} ${d.kind} ${d.name}\n${parts[i].text}`).join('\n');
  const fullTokens = [...new Set([...defFiles, ...callers])].reduce((n, f) => n + (graph.byFile.get(f)?.tokens || 0), 0);
  const budget = Math.max(0, Math.floor(tokenBudget) || 0);
  const truncated = estimateTokens(slice) > budget;
  if (truncated) slice = slice.slice(0, budget * 4);
  const tokens = estimateTokens(slice);
  return { found: true, truncated, boundaryUnknown, name, definitions: defs, callers, callees, slice, tokens, fullFileTokens: fullTokens,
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
