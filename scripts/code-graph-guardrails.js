#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { listGateTemplates } = require('./gate-templates');

const DEFAULT_GRAPH_TOOL = 'code-graph';
const KNOWLEDGE_GRAPH_CATEGORY = 'Knowledge Graph Safety';

const CODE_EXTENSIONS = new Set(['.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx']);
const SKIP_DIRS = new Set([
  'node_modules', '.git', 'dist', 'build', '.next', 'coverage', '.cache', '.turbo', 'vendor',
]);
const KNOWN_GENERATED_ARTIFACTS = [
  'spannercg.json',
  'index.scip',
  '.codegraph/index.json',
  '.understand-anything/graph.json',
  'graphify-out/graph.json',
];
const IMPORT_PATTERNS = [
  /require\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
  /(?:import|export)\s+(?:[^'"]*?\s+from\s+)?['"]([^'"]+)['"]/g,
];

function splitCsv(value) {
  if (Array.isArray(value)) return value.map(String).map((item) => item.trim()).filter(Boolean);
  if (value === undefined || value === null || value === true) return [];
  return String(value)
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
}

function unique(values) {
  return Array.from(new Set(values.filter(Boolean)));
}

function toPosix(filePath) {
  return filePath.split(path.sep).join('/');
}

function isTestFile(relPath) {
  return /(?:^|\/)(?:tests?|__tests__)\/|\.(?:test|spec)\.[cm]?[jt]sx?$/i.test(relPath);
}

function inferLayer(relPath) {
  const parts = toPosix(relPath).split('/').filter(Boolean);
  if (parts.length <= 1) return 'root';
  const first = parts[0];
  if (first === 'src' && parts.length >= 3) return parts[1];
  return first;
}

function walkCodeFiles(rootDir, currentDir = rootDir, out = []) {
  if (!fs.existsSync(currentDir)) return out;
  for (const entry of fs.readdirSync(currentDir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      walkCodeFiles(rootDir, path.join(currentDir, entry.name), out);
    } else if (entry.isFile() && CODE_EXTENSIONS.has(path.extname(entry.name))) {
      out.push(toPosix(path.relative(rootDir, path.join(currentDir, entry.name))));
    }
  }
  return out;
}

function resolveImportTarget(fromRel, specifier, fileSet) {
  if (!specifier || !specifier.startsWith('.')) return null;
  const baseDir = path.posix.dirname(fromRel);
  const joined = path.posix.normalize(path.posix.join(baseDir, specifier));
  const candidates = [
    joined,
    ...Array.from(CODE_EXTENSIONS).map((ext) => `${joined}${ext}`),
    ...Array.from(CODE_EXTENSIONS).map((ext) => `${joined}/index${ext}`),
  ];
  return candidates.find((candidate) => fileSet.has(candidate)) || null;
}

/**
 * Zero-spend local static dependency graph & multi-hop blast-radius analyzer.
 * Mirrors Google Cloud SpannerCG's "from file scans to graph queries" model offline:
 * computes transitive callers, affected test suites, centrality hubs, detected graph
 * artifacts (including spannercg.json / index.scip), and estimated token savings vs
 * full-repository file scanning.
 */
function analyzeLocalCodeGraph(scanRoot, targetFiles = []) {
  const rootDir = path.resolve(scanRoot);
  const allFiles = walkCodeFiles(rootDir);
  const fileSet = new Set(allFiles);
  const reverseEdges = new Map();
  const fileBytes = new Map();

  for (const rel of allFiles) {
    reverseEdges.set(rel, new Set());
  }

  for (const rel of allFiles) {
    const fullPath = path.join(rootDir, rel);
    const content = fs.readFileSync(fullPath, 'utf8');
    fileBytes.set(rel, Buffer.byteLength(content, 'utf8'));

    for (const pattern of IMPORT_PATTERNS) {
      pattern.lastIndex = 0;
      let match;
      while ((match = pattern.exec(content)) !== null) {
        const target = resolveImportTarget(rel, match[1], fileSet);
        if (target && target !== rel) {
          reverseEdges.get(target).add(rel);
        }
      }
    }
  }

  const normalizedTargets = unique(targetFiles.map((f) => toPosix(f).replace(/^\.\//, '')))
    .filter((f) => fileSet.has(f));

  // BFS multi-hop transitive callers for target files
  const visited = new Set(normalizedTargets);
  const queue = [...normalizedTargets];
  const downstreamCallers = new Set();

  while (queue.length > 0) {
    const current = queue.shift();
    const callers = reverseEdges.get(current);
    if (!callers) continue;
    for (const caller of callers) {
      downstreamCallers.add(caller);
      if (!visited.has(caller)) {
        visited.add(caller);
        queue.push(caller);
      }
    }
  }

  const impactedFiles = unique([...normalizedTargets, ...downstreamCallers]);
  const affectedTests = impactedFiles.filter((f) => isTestFile(f)).sort();
  const impactedNonTestFiles = impactedFiles.filter((f) => !isTestFile(f)).sort();

  // Detect high-centrality hubs among targets (or across repo if no targets passed)
  const hubCandidates = normalizedTargets.length > 0 ? normalizedTargets : allFiles;
  const centralFiles = hubCandidates
    .map((file) => ({ file, callers: (reverseEdges.get(file) || new Set()).size }))
    .filter((entry) => entry.callers >= 2)
    .sort((a, b) => b.callers - a.callers)
    .slice(0, 10)
    .map((entry) => entry.file);

  const layersTouched = unique(impactedNonTestFiles.map((f) => inferLayer(f)));

  const detectedArtifacts = KNOWN_GENERATED_ARTIFACTS.filter((artifact) =>
    fs.existsSync(path.join(rootDir, artifact)),
  );
  const spannercgDetected = detectedArtifacts.includes('spannercg.json') || detectedArtifacts.includes('index.scip');

  // Token-cost estimate (4 bytes ~= 1 token) comparing full-repo scan vs graph-guided slice
  const fullRepoBytes = allFiles.reduce((sum, f) => sum + (fileBytes.get(f) || 0), 0);
  const targetedBytes = impactedFiles.reduce((sum, f) => sum + (fileBytes.get(f) || 0), 0);
  const fullScanTokens = Math.ceil(fullRepoBytes / 4);
  const targetedTokens = Math.ceil(targetedBytes / 4);
  const estimatedTokenReductionPct = fullScanTokens > 0 && impactedFiles.length > 0
    ? Number((((fullScanTokens - targetedTokens) / fullScanTokens) * 100).toFixed(1))
    : 0;

  let blastRadiusTier = 'low';
  if (impactedFiles.length >= 10 || layersTouched.length >= 3) blastRadiusTier = 'high';
  else if (impactedFiles.length >= 3 || layersTouched.length >= 2) blastRadiusTier = 'medium';

  return {
    scanRoot: rootDir,
    indexedFiles: allFiles.length,
    targetFiles: normalizedTargets,
    downstreamCallers: Array.from(downstreamCallers).sort(),
    impactedFiles: impactedFiles.sort(),
    affectedTests,
    centralFiles,
    layersTouched,
    detectedArtifacts,
    spannercgDetected,
    blastRadiusTier,
    tokenBudget: {
      fullScanTokens,
      targetedTokens,
      estimatedTokenReductionPct,
      targetedFileCount: impactedFiles.length,
      totalRepoFileCount: allFiles.length,
    },
  };
}

function normalizeOptions(options = {}) {
  const scanRoot = options['scan-root'] ? String(options['scan-root']).trim() : null;
  const targetFiles = unique([
    ...splitCsv(options['target-files']),
    ...splitCsv(options.targets),
  ]);

  let localGraph = null;
  if (scanRoot) {
    localGraph = analyzeLocalCodeGraph(scanRoot, targetFiles);
  }

  const layers = unique([
    ...splitCsv(options.layers),
    ...splitCsv(options['layers-touched']),
    ...(localGraph ? localGraph.layersTouched : []),
  ]);
  const centralFiles = unique([
    ...splitCsv(options['central-files']),
    ...splitCsv(options.centrality === 'high' || options.centrality === 'critical' ? options.files : []),
    ...(localGraph ? localGraph.centralFiles : []),
  ]);
  const generatedArtifacts = unique([
    ...splitCsv(options['generated-artifacts']),
    ...splitCsv(options.artifacts),
    ...(localGraph ? localGraph.detectedArtifacts : []),
  ]);

  const rawChanged = options['changed-files'];
  const explicitChanged = rawChanged !== undefined && rawChanged !== null && rawChanged !== '' && Number.isFinite(Number(rawChanged))
    ? Number(rawChanged)
    : null;
  const changedFiles = explicitChanged !== null
    ? explicitChanged
    : (localGraph && localGraph.impactedFiles.length > 0 ? localGraph.impactedFiles.length : null);

  const explicitTool = String(options['graph-tool'] || options.tool || '').trim();
  const graphTool = explicitTool || (localGraph?.spannercgDetected ? 'spannercg' : DEFAULT_GRAPH_TOOL);

  return {
    graphTool,
    graphPath: options['graph-path'] ? String(options['graph-path']).trim() : null,
    scanRoot,
    targetFiles,
    centralFiles,
    layersTouched: layers,
    generatedArtifacts,
    changedFiles,
    localGraph,
  };
}

function gateApplicability(template, options) {
  if (template.id === 'require-diff-impact-before-central-edit') {
    return options.centralFiles.length > 0;
  }
  if (template.id === 'checkpoint-cross-layer-refactor') {
    return options.layersTouched.length >= 2;
  }
  if (template.id === 'protect-graph-generated-artifacts') {
    return options.generatedArtifacts.length > 0 || Boolean(options.graphPath);
  }
  return false;
}

function buildSignalSummary(options) {
  const signals = [];
  if (options.centralFiles.length > 0) {
    signals.push({
      id: 'central_files',
      label: 'High-centrality files',
      values: options.centralFiles,
      risk: 'central edits can break many downstream paths',
    });
  }
  if (options.layersTouched.length >= 2) {
    signals.push({
      id: 'cross_layer_refactor',
      label: 'Cross-layer refactor',
      values: options.layersTouched,
      risk: 'one run is crossing architectural layers',
    });
  }
  if (options.generatedArtifacts.length > 0 || options.graphPath) {
    signals.push({
      id: 'generated_graph_artifacts',
      label: 'Generated graph artifacts',
      values: unique([...options.generatedArtifacts, options.graphPath ? path.normalize(options.graphPath) : null]),
      risk: 'graph outputs should be regenerated from source, not hand-edited',
    });
  }
  if (options.changedFiles !== null && options.changedFiles >= 20) {
    signals.push({
      id: 'large_blast_radius',
      label: 'Large blast radius',
      values: [`${options.changedFiles} changed files`],
      risk: 'large graph-informed changes should be checkpointed before execution continues',
    });
  }
  return signals;
}

function buildCodeGraphGuardrailsPlan(rawOptions, templatesPath) {
  const options = normalizeOptions(rawOptions || {});
  const templates = listGateTemplates(templatesPath)
    .filter((template) => template.category === KNOWLEDGE_GRAPH_CATEGORY);
  const signals = buildSignalSummary(options);
  const recommendedTemplates = templates.map((template) => ({
    ...template,
    recommended: gateApplicability(template, options),
  }));

  const activeTemplates = recommendedTemplates.filter((template) => template.recommended);
  const status = activeTemplates.length > 0 ? 'actionable' : 'ready';

  const result = {
    name: 'thumbgate-code-graph-guardrails',
    status,
    graphTool: options.graphTool,
    graphPath: options.graphPath,
    summary: {
      signalCount: signals.length,
      templateCount: templates.length,
      recommendedTemplateCount: activeTemplates.length,
      changedFiles: options.changedFiles,
    },
    signals,
    templates: recommendedTemplates,
    nextActions: buildNextActions(options.localGraph),
    exampleCommand: 'npx thumbgate code-graph-guardrails --central-files=src/api/server.js --layers=api,data --generated-artifacts=.codegraph/index.json --json',
  };

  if (options.localGraph) {
    result.blastRadius = {
      tier: options.localGraph.blastRadiusTier,
      indexedFiles: options.localGraph.indexedFiles,
      targetFiles: options.localGraph.targetFiles,
      downstreamCallers: options.localGraph.downstreamCallers,
      affectedTests: options.localGraph.affectedTests,
      spannercgDetected: options.localGraph.spannercgDetected,
      tokenBudget: options.localGraph.tokenBudget,
    };
  }

  return result;
}

function buildNextActions(localGraph) {
  const actions = [
    'Generate or refresh the code graph before a risky agent edit session.',
    'Tag central files, architecture layers, and generated graph outputs in your agent context.',
    'Enable the recommended Knowledge Graph Safety templates as pre-action gates.',
    'Capture thumbs-down corrections when a graph-informed action still misses impact review.',
  ];
  if (localGraph && localGraph.affectedTests.length > 0) {
    const preview = localGraph.affectedTests.slice(0, 8).join(', ');
    const more = localGraph.affectedTests.length > 8 ? ` (+${localGraph.affectedTests.length - 8} more)` : '';
    actions.unshift(`Run the ${localGraph.affectedTests.length} affected test file(s) before committing: ${preview}${more}`);
  }
  return actions;
}

function formatCodeGraphGuardrailsPlan(report) {
  const lines = [
    '',
    'ThumbGate Code Graph Guardrails',
    '-'.repeat(36),
    `Status     : ${report.status}`,
    `Graph tool : ${report.graphTool}`,
  ];
  if (report.graphPath) lines.push(`Graph path : ${report.graphPath}`);
  lines.push(`Signals    : ${report.summary.signalCount}`);
  lines.push(`Templates  : ${report.summary.recommendedTemplateCount}/${report.summary.templateCount} recommended`);

  if (report.blastRadius) {
    const b = report.blastRadius;
    lines.push(
      `Blast tier : ${b.tier} (${b.downstreamCallers.length} downstream caller(s), ${b.affectedTests.length} affected test(s))`,
      `Token save : ~${b.tokenBudget.estimatedTokenReductionPct}% (${b.tokenBudget.targetedTokens} vs ${b.tokenBudget.fullScanTokens} full-scan tokens)`,
    );
  }

  if (report.signals.length > 0) {
    lines.push('', 'Detected graph risk signals:');
    for (const signal of report.signals) {
      lines.push(`  - ${signal.label}: ${signal.values.join(', ')}`);
      lines.push(`    Risk: ${signal.risk}`);
    }
  }

  lines.push('', 'Recommended templates:');
  for (const template of report.templates.filter((entry) => entry.recommended)) {
    lines.push(`  - ${template.id} [${template.defaultAction}]`);
    lines.push(`    ${template.roi}`);
  }
  if (report.summary.recommendedTemplateCount === 0) {
    lines.push('  - No graph-specific signals were passed. Start by supplying --central-files, --layers, --generated-artifacts, or --scan-root.');
  }

  lines.push('', 'Next actions:');
  for (const action of report.nextActions) lines.push(`  - ${action}`);
  lines.push('', `Example: ${report.exampleCommand}`, '');
  return `${lines.join('\n')}\n`;
}

module.exports = {
  analyzeLocalCodeGraph,
  buildCodeGraphGuardrailsPlan,
  formatCodeGraphGuardrailsPlan,
  normalizeOptions,
};
