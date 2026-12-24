'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const root = path.join(__dirname, '..');

function readJson(relativePath) {
  return JSON.parse(fs.readFileSync(path.join(root, relativePath), 'utf8'));
}

test('VS Code extension registers ThumbGate MCP provider and conversion commands', () => {
  const manifest = readJson('plugins/vscode-extension/package.json');
  const extension = fs.readFileSync(path.join(root, 'plugins/vscode-extension/src/extension.js'), 'utf8');
  const readme = fs.readFileSync(path.join(root, 'plugins/vscode-extension/README.md'), 'utf8');
  const licensePath = path.join(root, 'plugins/vscode-extension/LICENSE');

  assert.equal(manifest.name, 'thumbgate');
  assert.equal(manifest.displayName, 'ThumbGate');
  assert.equal(manifest.publisher, 'igorganapolsky');
  assert.equal(manifest.main, './src/extension.js');
  assert.equal(manifest.galleryBanner.color, '#0f172a');
  assert.equal(manifest.galleryBanner.theme, 'dark');
  assert.ok(manifest.categories.includes('Testing'));
  assert.ok(manifest.categories.includes('Linters'));
  assert.ok(manifest.keywords.includes('antigravity'));
  assert.ok(manifest.keywords.includes('cursor'));
  assert.equal(manifest.contributes.mcpServerDefinitionProviders[0].id, 'thumbgate');
  assert.deepEqual(
    manifest.contributes.commands.map((command) => command.command),
    [
      'thumbgate.initWorkspace',
      'thumbgate.openDashboard',
      'thumbgate.capturePositive',
      'thumbgate.captureNegative',
      'thumbgate.showStats',
      'thumbgate.upgradePro',
    ],
  );
  assert.match(extension, /registerMcpServerDefinitionProvider/);
  assert.match(extension, /McpStdioServerDefinition/);
  assert.match(extension, /cp\.execFile\(runtime\.command, runtime\.args/);
  assert.match(extension, /'runtime', 'bin', 'cli\.js'/);
  assert.match(extension, /writeWorkspaceMcpConfig/);
  assert.doesNotMatch(extension, /--agent', 'vscode/);
  assert.match(readme, /Open VSX/i);
  assert.match(readme, /Antigravity/i);
  assert.match(readme, /advisory MCP tools/);
  assert.match(readme, /https:\/\/thumbgate\.ai\/host-matrix/);
  assert.match(readme, /https:\/\/thumbgate\.ai\//);
  assert.doesNotMatch(readme, /Distribution Status/);
  const distributionDoc = fs.readFileSync(path.join(root, 'docs/IDE_MARKETPLACE_DISTRIBUTION.md'), 'utf8');
  assert.match(distributionDoc, /VS Code Marketplace availability until the listing exists/i);
  assert.match(distributionDoc, /Do not claim Marketplace installs/i);
  assert.ok(fs.existsSync(licensePath));
  assert.ok(fs.existsSync(path.join(root, 'plugins/vscode-extension/assets/marketplace-hero.png')));
  assert.ok(fs.existsSync(path.join(root, 'plugins/vscode-extension/assets/marketplace-flow.png')));
  assert.ok(fs.existsSync(path.join(root, 'plugins/vscode-extension/assets/marketplace-hero.svg')));
  assert.ok(fs.existsSync(path.join(root, 'plugins/vscode-extension/assets/marketplace-flow.svg')));
});

test('VS Code workspace MCP writer creates the official .vscode/mcp.json shape', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'thumbgate-vscode-mcp-'));
  const extensionPath = path.join(root, 'plugins/vscode-extension/src/extension.js');
  const vscodeStub = {
    workspace: {},
    window: {},
    commands: {},
    env: {},
    Uri: { parse(value) { return value; } },
  };
  const Module = require('node:module');
  const originalLoad = Module._load;

  try {
    Module._load = function patchedLoad(request, parent, isMain) {
      if (request === 'vscode') return vscodeStub;
      return originalLoad.call(this, request, parent, isMain);
    };
    delete require.cache[extensionPath];
    const extension = require(extensionPath);
    const writtenPath = extension.writeWorkspaceMcpConfig(path.join(tmp, '.vscode', 'mcp.json'));
    const mcp = JSON.parse(fs.readFileSync(writtenPath, 'utf8'));

    const server = mcp.servers.thumbgate;
    assert.deepEqual(server, extension.thumbgateMcpServerConfig());
    assert.deepEqual(server.args, [path.join(root, 'plugins/vscode-extension/runtime/bin/cli.js'), 'serve']);
    assert.equal(server.env.THUMBGATE_NO_AUTO_UPDATE, '1');
    assert.equal(server.env.THUMBGATE_NO_DELEGATE, '1');
    assert.ok([process.execPath, 'node'].includes(server.command));
    fs.writeFileSync(writtenPath, '{"servers":{"other":{"command":"tool"}}}');
    extension.writeWorkspaceMcpConfig(writtenPath);
    assert.equal(JSON.parse(fs.readFileSync(writtenPath)).servers.other.command, 'tool');
    fs.writeFileSync(writtenPath, '// JSONC config');
    assert.throws(() => extension.writeWorkspaceMcpConfig(writtenPath), SyntaxError);
    assert.equal(fs.readFileSync(writtenPath, 'utf8'), '// JSONC config');
  } finally {
    Module._load = originalLoad;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Antigravity install path is VSIX/Open VSX-compatible without overclaiming marketplace status', () => {
  const install = fs.readFileSync(path.join(root, 'plugins/antigravity-extension/INSTALL.md'), 'utf8');

  assert.match(install, /VS Code-compatible/i);
  assert.match(install, /Open VSX/i);
  assert.match(install, /direct VSIX/i);
  assert.match(install, /no claim of a first-party Antigravity Marketplace listing/);
  assert.match(install, /runtime\/bin\/cli\.js/);
});

test('JetBrains scaffold points to the same ThumbGate runtime and Marketplace path', () => {
  const build = fs.readFileSync(path.join(root, 'plugins/jetbrains-plugin/build.gradle.kts'), 'utf8');
  const settings = fs.readFileSync(path.join(root, 'plugins/jetbrains-plugin/settings.gradle.kts'), 'utf8');
  const pluginXml = fs.readFileSync(path.join(root, 'plugins/jetbrains-plugin/src/main/resources/META-INF/plugin.xml'), 'utf8');
  const actions = fs.readFileSync(path.join(root, 'plugins/jetbrains-plugin/src/main/kotlin/ai/thumbgate/jetbrains/ThumbGateActions.kt'), 'utf8');
  const readme = fs.readFileSync(path.join(root, 'plugins/jetbrains-plugin/README.md'), 'utf8');

  assert.match(build, /org\.jetbrains\.intellij\.platform/);
  assert.match(build, /org\.jetbrains\.kotlin\.jvm"\) version "2\.3\.0"/);
  assert.doesNotMatch(build, /org\.jetbrains\.intellij\.platform"\) version/);
  assert.match(settings, /org\.jetbrains\.intellij\.platform\.settings/);
  assert.match(settings, /version "2\.16\.0"/);
  assert.match(settings, /defaultRepositories\(\)/);
  assert.match(build, /intellijIdeaCommunity/);
  assert.match(pluginXml, /ai\.thumbgate\.jetbrains/);
  assert.match(pluginXml, /ThumbGate: Init Project/);
  assert.match(actions, /"command": "thumbgate"/);
  assert.match(actions, /"args": \["serve"\]/);
  assert.match(actions, /\.mcp\.json/);
  assert.match(readme, /JetBrains Marketplace/);
  assert.match(readme, /Do not claim installs/);
});

test('README and distribution docs promote IDE marketplaces without claiming publication', () => {
  const readme = (fs.readFileSync(path.join(root, 'README.md'), 'utf8') + '\n' + fs.readFileSync(path.join(root, 'docs', 'README-DETAILS.md'), 'utf8'));
  const distribution = fs.readFileSync(path.join(root, 'docs/PLUGIN_DISTRIBUTION.md'), 'utf8');
  const ideDistribution = fs.readFileSync(path.join(root, 'docs/IDE_MARKETPLACE_DISTRIBUTION.md'), 'utf8');
  const cursorReadme = fs.readFileSync(path.join(root, 'plugins/cursor-marketplace/README.md'), 'utf8');
  const publishWorkflow = fs.readFileSync(path.join(root, '.github/workflows/publish-ide-marketplace.yml'), 'utf8');

  assert.match(readme, /VS Code \/ Open VSX/);
  assert.match(readme, /JetBrains/);
  assert.match(readme, /Antigravity-compatible/);
  assert.match(distribution, /VS Code \/ Open VSX/);
  assert.match(distribution, /JetBrains Marketplace/);
  assert.match(distribution, /Antigravity/);
  assert.match(distribution, /Cursor plugin bundle/);
  assert.match(distribution, /public Cursor Marketplace availability is not yet proven/);
  assert.match(ideDistribution, /Open VSX has a published ThumbGate listing/);
  assert.match(ideDistribution, /VS Code Marketplace .* no listing found/);
  assert.match(ideDistribution, /Cursor plugin bundle/);
  assert.match(ideDistribution, /Cursor dashboard screenshot from 2026-06-03 shows no installed ThumbGate plugin/);
  assert.match(cursorReadme, /Cursor Marketplace Status/);
  assert.match(cursorReadme, /do not claim public Cursor Marketplace availability/);
  assert.match(cursorReadme, /thumbgate init --agent cursor/);
  assert.doesNotMatch(cursorReadme, /Search for \*\*ThumbGate\*\* in the Cursor marketplace and install/);
  assert.match(publishWorkflow, /Publish IDE Marketplace Extension/);
  assert.match(publishWorkflow, /OVSX_PAT/);
  assert.doesNotMatch(publishWorkflow, /VSCE_PAT/);
  assert.match(publishWorkflow, /id-token: write/);
  assert.match(publishWorkflow, /vsce publish .*--oidc/);
  assert.match(publishWorkflow, /Verify marketplace publishing credentials/);
  assert.match(publishWorkflow, /Missing marketplace publish secrets/);
  assert.match(publishWorkflow, /IDE Marketplace Publish Skipped/);
  assert.match(publishWorkflow, /publish_ready=false/);
  assert.match(publishWorkflow, /publish_ready == 'true'/);
  assert.match(publishWorkflow, /PUBLISH_IDE_MARKETPLACE_REQUIRED/);
  assert.doesNotMatch(publishWorkflow, /IDE Marketplace Publish Blocked/);
  assert.match(publishWorkflow, /node scripts\/build-vscode-extension\.js/);
  assert.match(publishWorkflow, /ovsx publish/);
  assert.match(publishWorkflow, /for tool in ovsx vsce/);
  assert.match(publishWorkflow, /package-manager-cache: false/);
  assert.match(publishWorkflow, /gh release upload .*\.sha256/);
  assert.ok(publishWorkflow.indexOf('gh release upload') < publishWorkflow.indexOf('Verify marketplace publishing credentials'));
});

test('direct VSIX carries the matching CLI and launches both MCP and stats without downloads', async (t) => {
  const cp = require('node:child_process');
  const { packageVsix } = require('../scripts/build-vscode-extension');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'thumbgate vsix '));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const { version } = readJson('plugins/vscode-extension/package.json');
  function writeRuntime(dir, extra = {}) {
    fs.mkdirSync(path.join(dir, 'bin'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ version, ...extra }));
    fs.writeFileSync(path.join(dir, 'bin/cli.js'), 'console.log(process.argv[2], process.env.THUMBGATE_NO_DELEGATE)');
  }
  assert.throws(() => packageVsix(tmp, dir => writeRuntime(dir, { version: '0.0.1' })), /matching dependency-free/);
  assert.throws(() => packageVsix(tmp, dir => writeRuntime(dir, { dependencies: { external: '*' } })), /matching dependency-free/);
  if (!fs.existsSync('/usr/bin/zip') || !fs.existsSync('/usr/bin/unzip')) {
    t.skip('Direct archive packaging needs zip and unzip');
    return;
  }
  const vsix = packageVsix(tmp, writeRuntime);
  cp.execFileSync('/usr/bin/unzip', ['-q', vsix, '-d', tmp]);
  const xml = fs.readFileSync(path.join(tmp, 'extension.vsixmanifest'), 'utf8');
  assert.ok(xml.includes('Version="' + version + '"'));
  assert.ok(fs.readFileSync(path.join(tmp, '[Content_Types].xml'), 'utf8').includes('Extension="vsixmanifest"'));
  const Module = require('node:module');
  const load = Module._load;
  const commands = {};
  let provider, stats;
  const api = {
    commands: { registerCommand(id, fn) { commands[id] = fn; } },
    lm: { registerMcpServerDefinitionProvider(id, p) { provider = p; } },
    McpStdioServerDefinition: class {
      constructor(label, command, args, env, serverVersion) {
        Object.assign(this, { label, command, args, env, serverVersion });
      }
    },
    workspace: { workspaceFolders: [{ uri: { fsPath: tmp } }] },
    window: { createOutputChannel: () => ({ clear() {}, appendLine(line) { stats = line; }, show() {} }) },
  };
  try {
    Module._load = function (name, ...args) {
      return name === 'vscode' ? api : load.call(this, name, ...args);
    };
    const extension = require(path.join(tmp, 'extension/src/extension.js'));
    extension.activate({ subscriptions: [] });
    const [server] = provider.provideMcpServerDefinitions();
    assert.equal(server.serverVersion, version);
    assert.equal(server.label, 'ThumbGate');
    assert.equal(server.args[0], fs.realpathSync(path.join(tmp, 'extension/runtime/bin/cli.js')));
    assert.equal(cp.execFileSync(server.command, server.args, { cwd: tmp, env: { PATH: process.env.PATH, ...server.env }, encoding: 'utf8' }).trim(), 'serve 1');
    await commands['thumbgate.showStats']();
    assert.equal(stats, 'stats 1');
  } finally {
    Module._load = load;
  }
});
