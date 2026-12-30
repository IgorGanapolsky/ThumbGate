const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const pluginDir = path.join(root, 'plugins/cursor-marketplace');

function readJson(relativePath) {
  return JSON.parse(fs.readFileSync(path.join(root, relativePath), 'utf-8'));
}

/**
 * Parse YAML frontmatter delimited by --- from a file.
 * Returns an object with key-value pairs from the frontmatter.
 */
function parseFrontmatter(filePath) {
  const content = fs.readFileSync(filePath, 'utf-8');
  const match = content.match(/^---\n([\s\S]*?)\n---/);
  if (!match) return null;
  const fm = {};
  for (const line of match[1].split('\n')) {
    const colonIdx = line.indexOf(':');
    if (colonIdx === -1) continue;
    const key = line.slice(0, colonIdx).trim();
    let value = line.slice(colonIdx + 1).trim();
    if (value === 'true') value = true;
    else if (value === 'false') value = false;
    fm[key] = value;
  }
  return fm;
}

const canonicalDescription = 'ThumbGate checks shell commands before they run. Give a command a thumbs-down to flag matching retries. Learned rules warn by default.';

test('cursor marketplace manifest points at a valid plugin directory', () => {
  const packageJson = readJson('package.json');
  const marketplace = readJson('.cursor-plugin/marketplace.json');
  const pluginManifest = readJson('plugins/cursor-marketplace/.cursor-plugin/plugin.json');
  const pluginEntry = marketplace.plugins.find((plugin) => plugin.name === 'thumbgate');

  assert.equal(marketplace.name, 'thumbgate-marketplace');
  assert.equal(marketplace.owner.name, 'Igor Ganapolsky');
  assert.equal(marketplace.metadata.version, packageJson.version);
  assert.equal(marketplace.metadata.description, canonicalDescription);
  assert.equal(readJson('plugins/cursor-marketplace/plugin.json').description, canonicalDescription);
  assert.ok(pluginEntry, 'marketplace entry for thumbgate should exist');
  assert.equal(pluginEntry.name, pluginManifest.name, 'marketplace entry should match plugin manifest name');
  assert.equal(pluginEntry.source, 'plugins/cursor-marketplace');
  assert.equal(pluginEntry.description, canonicalDescription);
  assert.equal(path.isAbsolute(pluginEntry.source), false, 'plugin source must be repo-relative');
  assert.equal(pluginEntry.source.includes('..'), false, 'plugin source must not use path traversal');
  assert.equal(fs.existsSync(path.join(root, pluginEntry.source, '.cursor-plugin', 'plugin.json')), true);
});

test('cursor plugin manifest uses marketplace-safe metadata and committed assets', () => {
  const pluginManifest = readJson('plugins/cursor-marketplace/.cursor-plugin/plugin.json');
  const readmePath = path.join(root, 'plugins/cursor-marketplace/README.md');
  const logoPath = path.join(root, 'plugins/cursor-marketplace', pluginManifest.logo);

  assert.match(pluginManifest.name, /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/);
  assert.equal(pluginManifest.name, 'thumbgate');
  assert.equal(pluginManifest.displayName, 'ThumbGate');
  assert.equal(pluginManifest.description, canonicalDescription);
  assert.equal(path.isAbsolute(pluginManifest.logo), false, 'logo must be repo-relative');
  assert.equal(pluginManifest.logo.includes('..'), false, 'logo path must not use path traversal');
  assert.equal(fs.existsSync(readmePath), true, 'plugin README should exist');
  assert.equal(fs.existsSync(logoPath), true, 'plugin logo should exist');
});

test('cursor plugin MCP config uses mcp.json (not .mcp.json) with the correct ThumbGate server', () => {
  const mcpPath = path.join(pluginDir, 'mcp.json');
  const dotMcpPath = path.join(pluginDir, '.mcp.json');

  assert.equal(fs.existsSync(mcpPath), true, 'mcp.json must exist (no dot prefix)');
  assert.equal(fs.existsSync(dotMcpPath), false, '.mcp.json must not exist (use mcp.json instead)');

  const pluginConfig = JSON.parse(fs.readFileSync(mcpPath, 'utf-8'));
  const server = pluginConfig.mcpServers.thumbgate;

  assert.equal(server.command, 'bash');
  assert.deepEqual(server.args, ['-c', fs.readFileSync(path.join(pluginDir, 'scripts', 'mcp-launch.sh'), 'utf8'), 'thumbgate-mcp', '${CLAUDE_PLUGIN_ROOT}', 'serve']);
  assert.doesNotMatch(JSON.stringify(server), /npx|npm/);
  assert.equal(JSON.stringify(server).includes('/Users/'), false, 'plugin config must not hardcode local paths');
});

test('cursor plugin docs explain runtime updates versus listing updates', () => {
  const readme = fs.readFileSync(path.join(root, 'plugins/cursor-marketplace/README.md'), 'utf-8');
  const opsDocPath = path.join(root, 'docs/CURSOR_PLUGIN_OPERATIONS.md');
  const opsDoc = fs.readFileSync(opsDocPath, 'utf-8');

  assert.match(readme, /Cursor Directory/i);
  assert.match(readme, /does not refresh|does not auto-refresh/i);
  assert.match(readme, /ThumbGate/);
  assert.match(readme, /thumbgate/);
  assert.match(readme, new RegExp(canonicalDescription.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.ok(readme.includes('${CLAUDE_PLUGIN_ROOT}/scripts/mcp-serve.sh'));
  assert.match(readme, /History-aware lesson distillation/i);
  assert.match(readme, /up to 8 prior recorded entries/i);
  assert.match(readme, /60-second follow-up/i);
  assert.match(readme, /failed tool call/i);
  assert.match(readme, /relatedFeedbackId/);
  assert.equal(fs.existsSync(opsDocPath), true, 'Cursor plugin operations doc should exist');
  assert.match(opsDoc, /Cursor Marketplace/i);
  assert.match(opsDoc, /Cursor Directory/i);
  assert.match(opsDoc, /Display name: `ThumbGate`/);
  assert.match(opsDoc, /Plugin slug: `thumbgate`/);
  assert.match(opsDoc, /npm publish/i);
  assert.match(opsDoc, /VERIFICATION_EVIDENCE\.md/);
  assert.match(opsDoc, /history-aware lesson distillation/i);
  assert.match(opsDoc, /up to 8 prior recorded entries/i);
  assert.match(opsDoc, /60-second follow-up/i);
  assert.match(opsDoc, new RegExp(canonicalDescription.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
});

test('cursor feedback command, skill, and rule encode history-aware distillation inputs', () => {
  const command = fs.readFileSync(path.join(root, 'plugins/cursor-marketplace/commands/capture-feedback.md'), 'utf-8');
  const skill = fs.readFileSync(path.join(root, 'plugins/cursor-marketplace/skills/capture-feedback/SKILL.md'), 'utf-8');
  const rule = fs.readFileSync(path.join(root, 'plugins/cursor-marketplace/rules/feedback-capture.mdc'), 'utf-8');

  assert.match(command, /chatHistory/);
  assert.match(command, /relatedFeedbackId/);
  assert.match(command, /up to 8 prior recorded entries/i);
  assert.match(command, /60-second follow-up/i);
  assert.match(command, /failed tool call/i);
  assert.match(command, /history-aware distillation/i);

  assert.match(skill, /history-aware lesson distillation/i);
  assert.match(skill, /chatHistory/);
  assert.match(skill, /relatedFeedbackId/);
  assert.match(skill, /up to 8 prior recorded entries/i);
  assert.match(skill, /60-second follow-up/i);
  assert.match(skill, /whatWentWrong/);
  assert.match(skill, /whatToChange/);

  assert.match(rule, /history-aware lesson distillation/i);
  assert.match(rule, /chatHistory/);
  assert.match(rule, /relatedFeedbackId/);
  assert.match(rule, /up to 8 prior recorded entries/i);
  assert.match(rule, /60-second follow-up/i);
  assert.match(rule, /bare thumbs signal/i);
});

test('all skills have valid YAML frontmatter with name and description', () => {
  const skillsDir = path.join(pluginDir, 'skills');
  const skillDirs = fs.readdirSync(skillsDir, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name);

  assert.ok(skillDirs.length > 0, 'at least one skill must exist');

  for (const dir of skillDirs) {
    const skillPath = path.join(skillsDir, dir, 'SKILL.md');
    assert.equal(fs.existsSync(skillPath), true, `${dir}/SKILL.md must exist`);

    const fm = parseFrontmatter(skillPath);
    assert.ok(fm, `${dir}/SKILL.md must have YAML frontmatter`);
    assert.ok(typeof fm.name === 'string' && fm.name.length > 0, `${dir}/SKILL.md frontmatter must have non-empty name`);
    assert.ok(typeof fm.description === 'string' && fm.description.length > 0, `${dir}/SKILL.md frontmatter must have non-empty description`);
  }
});

test('all rules (.mdc) have valid YAML frontmatter with description and alwaysApply', () => {
  const rulesDir = path.join(pluginDir, 'rules');
  const ruleFiles = fs.readdirSync(rulesDir).filter((f) => f.endsWith('.mdc'));

  assert.ok(ruleFiles.length > 0, 'at least one .mdc rule must exist');

  for (const file of ruleFiles) {
    const rulePath = path.join(rulesDir, file);
    const fm = parseFrontmatter(rulePath);
    assert.ok(fm, `${file} must have YAML frontmatter`);
    assert.ok(typeof fm.description === 'string' && fm.description.length > 0, `${file} frontmatter must have non-empty description`);
    assert.equal(typeof fm.alwaysApply, 'boolean', `${file} frontmatter alwaysApply must be a boolean`);
  }
});

test('agent .md has valid YAML frontmatter with name and description', () => {
  const agentsDir = path.join(pluginDir, 'agents');
  const agentFiles = fs.readdirSync(agentsDir).filter((f) => f.endsWith('.md'));

  assert.ok(agentFiles.length > 0, 'at least one agent must exist');

  for (const file of agentFiles) {
    const agentPath = path.join(agentsDir, file);
    const fm = parseFrontmatter(agentPath);
    assert.ok(fm, `${file} must have YAML frontmatter`);
    assert.ok(typeof fm.name === 'string' && fm.name.length > 0, `${file} frontmatter must have non-empty name`);
    assert.ok(typeof fm.description === 'string' && fm.description.length > 0, `${file} frontmatter must have non-empty description`);
  }
});

test('cursor plugin covers programmatic SDK and cloud agent runs', () => {
  const skill = fs.readFileSync(path.join(pluginDir, 'skills/programmatic-agent-runs/SKILL.md'), 'utf-8');
  const agent = fs.readFileSync(path.join(pluginDir, 'agents/sdk-run-governor.md'), 'utf-8');
  const hooks = JSON.parse(fs.readFileSync(path.join(pluginDir, 'hooks/hooks.json'), 'utf-8'));
  assert.match(skill, /Cursor SDK/i);
  assert.match(skill, /cloud/i);
  assert.match(skill, /self-hosted/i);
  assert.match(skill, /subagents/i);
  assert.match(skill, /autoCreatePR/);
  assert.match(agent, /cloud VM/i);
  assert.match(agent, /subagent/i);
  // SDK and autoCreatePR runs are shell commands, and the gate sees every one.
  assert.ok(hooks.hooks.beforeShellExecution.every((hook) => hook.matcher === undefined));
});

test('command .md files have valid YAML frontmatter with name and description', () => {
  const commandsDir = path.join(pluginDir, 'commands');
  const commandFiles = fs.readdirSync(commandsDir).filter((f) => f.endsWith('.md'));

  assert.ok(commandFiles.length > 0, 'at least one command must exist');

  for (const file of commandFiles) {
    const cmdPath = path.join(commandsDir, file);
    const fm = parseFrontmatter(cmdPath);
    assert.ok(fm, `${file} must have YAML frontmatter`);
    assert.ok(typeof fm.name === 'string' && fm.name.length > 0, `${file} frontmatter must have non-empty name`);
    assert.ok(typeof fm.description === 'string' && fm.description.length > 0, `${file} frontmatter must have non-empty description`);
  }
});

test('hooks.json is valid JSON with correct hooks object structure', () => {
  const hooksPath = path.join(pluginDir, 'hooks/hooks.json');
  assert.equal(fs.existsSync(hooksPath), true, 'hooks/hooks.json must exist');

  const hooks = JSON.parse(fs.readFileSync(hooksPath, 'utf-8'));
  assert.ok(hooks.hooks, 'hooks.json must have a hooks object');
  assert.ok(hooks.hooks.beforeShellExecution, 'hooks must have beforeShellExecution');
  assert.ok(Array.isArray(hooks.hooks.beforeShellExecution), 'beforeShellExecution must be an array');

  // Since 195a697 the gate runs on every shell command, so beforeShellExecution
  // entries carry no keyword matcher (swarm-claim, az repos pr update, etc. are
  // all covered). tests/cursor-gate-path.test.js asserts the same.
  for (const hook of hooks.hooks.beforeShellExecution) {
    assert.ok(typeof hook.command === 'string', 'each hook must have a command string');
    assert.equal(hook.matcher, undefined, 'beforeShellExecution must run on every shell command');
  }
  assert.ok(Array.isArray(hooks.hooks.afterShellExecution), 'afterShellExecution must record swarm-claim.py');
  assert.match(hooks.hooks.afterShellExecution[0].matcher, /swarm-claim/);
});

test('scripts referenced in hooks.json exist and are executable', () => {
  const hooks = JSON.parse(fs.readFileSync(path.join(pluginDir, 'hooks/hooks.json'), 'utf-8'));

  const groups = Object.values(hooks.hooks).filter((value) => Array.isArray(value));
  for (const group of groups) {
    for (const hook of group) {
      // Strip an argument (`cursor-hook.sh stop`) and the plugin-root prefix stop hooks need.
      const scriptPath = path.join(pluginDir, String(hook.command).replace(/^"?\$\{CURSOR_PLUGIN_ROOT(?::-\.)?\}"?\//, './').split(/\s+/)[0]);
      assert.equal(fs.existsSync(scriptPath), true, `script ${hook.command} must exist`);

      const stats = fs.statSync(scriptPath);
      const isExecutable = (stats.mode & 0o111) !== 0;
      assert.equal(isExecutable, true, `script ${hook.command} must be executable`);
    }
  }
});

test('plugin logo file exists at the referenced path', () => {
  const pluginManifest = readJson('plugins/cursor-marketplace/.cursor-plugin/plugin.json');
  const logoPath = path.join(pluginDir, pluginManifest.logo);
  assert.equal(fs.existsSync(logoPath), true, `logo must exist at ${pluginManifest.logo}`);
});

test('plugin name is kebab-case', () => {
  const pluginManifest = readJson('plugins/cursor-marketplace/.cursor-plugin/plugin.json');
  assert.match(pluginManifest.name, /^[a-z0-9]+(-[a-z0-9]+)*$/, 'plugin name must be kebab-case');
});

test('no claude-specific tags in plugin.json keywords or marketplace.json tags', () => {
  const pluginManifest = readJson('plugins/cursor-marketplace/.cursor-plugin/plugin.json');
  const marketplace = readJson('.cursor-plugin/marketplace.json');
  const pluginEntry = marketplace.plugins.find((p) => p.name === 'thumbgate');

  const claudeTerms = ['claude-desktop', 'claude-code', 'claude', 'desktop-extension', 'anthropic'];

  for (const keyword of pluginManifest.keywords) {
    for (const term of claudeTerms) {
      assert.notEqual(keyword.toLowerCase(), term, `plugin.json keyword "${keyword}" is claude-specific`);
    }
  }

  for (const tag of pluginEntry.tags) {
    for (const term of claudeTerms) {
      assert.notEqual(tag.toLowerCase(), term, `marketplace.json tag "${tag}" is claude-specific`);
    }
  }
});
