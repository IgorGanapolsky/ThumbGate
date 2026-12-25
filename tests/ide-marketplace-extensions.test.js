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
  assert.doesNotMatch(extension, /thumbgate@/, 'npm can stay on an old build');
  assert.doesNotMatch(readme, /npx thumbgate|npm i(nstall)? [^\n]*thumbgate/, 'the store page must not send buyers to the frozen npm build');
  assert.doesNotMatch(readme, /thumbgate@latest/);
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
  const { version } = readJson('package.json');
  const packageUrl = `https://github.com/IgorGanapolsky/ThumbGate/releases/download/channel-github/thumbgate-${version}.tgz`;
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

    assert.deepEqual(mcp, {
      servers: {
        thumbgate: {
          command: 'npx',
          args: ['--yes', '--allow-remote=root', '--allow-scripts=better-sqlite3', '--package', packageUrl, 'thumbgate', 'serve'],
        },
      },
    });

    // The server VS Code starts by itself must be the same one, labelled with the version it runs.
    let provider;
    // Same parameters as the real class in @types/vscode.
    vscodeStub.McpStdioServerDefinition = class {
      constructor(label, command, args = [], env = {}, version) { Object.assign(this, { label, command, args, env, version }); }
    };
    vscodeStub.lm = { registerMcpServerDefinitionProvider(_id, value) { provider = value; return {}; } };
    vscodeStub.commands.registerCommand = () => ({});
    extension.activate({ subscriptions: [] });
    const [definition] = provider.provideMcpServerDefinitions();
    assert.equal(definition.label, 'ThumbGate');
    assert.equal(definition.command, 'npx');
    assert.deepEqual(definition.args, mcp.servers.thumbgate.args);
    assert.equal(definition.version, version);
  } finally {
    Module._load = originalLoad;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('VS Code commands start npx on Windows without a shell', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'thumbgate-vscode-win-'));
  const extensionPath = path.join(root, 'plugins/vscode-extension/src/extension.js');
  const Module = require('node:module');
  const originalLoad = Module._load;
  const touch = (...parts) => {
    const file = path.join(tmp, ...parts);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '');
    return file;
  };

  try {
    Module._load = function patchedLoad(request, parent, isMain) {
      return request === 'vscode' ? { workspace: {} } : originalLoad.call(this, request, parent, isMain);
    };
    delete require.cache[extensionPath];
    const { npxCommand } = require(extensionPath);
    const args = ['--yes', 'thumbgate', 'capture', '--context=he said "done" & left'];
    assert.deepEqual(npxCommand(args, 'linux', tmp), ['npx', args]);

    // The usual Node install: node.exe, npx.cmd and npm in one folder. Relative and unrelated PATH entries are skipped.
    const node = touch('nodejs', 'node.exe');
    touch('nodejs', 'npx.cmd');
    const script = touch('nodejs', 'node_modules', 'npm', 'bin', 'npx-cli.js');
    const nodejs = path.join(tmp, 'nodejs');
    assert.deepEqual(npxCommand(args, 'win32', `.;${tmp};"${nodejs}"`), [node, [script, ...args]]);

    // npm updated on its own (%APPDATA%/npm) has no node.exe beside it.
    const updated = touch('npm', 'node_modules', 'npm', 'bin', 'npx-cli.js');
    assert.deepEqual(npxCommand(args, 'win32', `${path.join(tmp, 'npm')};${nodejs}`), ['node', [updated, ...args]]);

    // A real npx.exe that comes first needs no help, and neither does a PATH without npm.
    touch('volta', 'npx.exe');
    assert.deepEqual(npxCommand(args, 'win32', `${path.join(tmp, 'volta')};${nodejs}`), ['npx', args]);
    assert.deepEqual(npxCommand(args, 'win32', ''), ['npx', args]);
  } finally {
    Module._load = originalLoad;
    delete require.cache[extensionPath];
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Init Workspace reports a failed thumbgate init', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'thumbgate-vscode-init-'));
  const extensionPath = path.join(root, 'plugins/vscode-extension/src/extension.js');
  const Module = require('node:module');
  const originalLoad = Module._load;
  const commands = {};
  const shown = [];
  let failure = Object.assign(new Error('Command failed: npx'), { code: 1 });
  const stub = {
    workspace: { workspaceFolders: [{ uri: { fsPath: tmp } }], asRelativePath: (file) => path.relative(tmp, file) },
    window: {
      showInformationMessage: (text) => shown.push(['info', text]),
      showErrorMessage: (text) => shown.push(['error', text]),
    },
    commands: { registerCommand: (id, run) => { commands[id] = run; return {}; } },
    env: {},
    Uri: {},
  };

  try {
    Module._load = function patchedLoad(request, parent, isMain) {
      if (request === 'vscode') return stub;
      if (request === 'node:child_process' && parent?.filename === extensionPath) {
        return { execFile: (_file, _args, _options, done) => done(failure, '', failure ? 'npm error E404' : '') };
      }
      return originalLoad.call(this, request, parent, isMain);
    };
    delete require.cache[extensionPath];
    require(extensionPath).activate({ subscriptions: [] });
    await commands['thumbgate.initWorkspace']();
    assert.deepEqual(shown.map(([kind]) => kind), ['error']);
    assert.match(shown[0][1], /added to .*mcp\.json, but thumbgate init failed: npm error E404/);
    failure = null;
    await commands['thumbgate.initWorkspace']();
    assert.equal(shown[1][0], 'info');
  } finally {
    Module._load = originalLoad;
    delete require.cache[extensionPath];
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Antigravity install path is VSIX/Open VSX-compatible without overclaiming marketplace status', () => {
  const install = fs.readFileSync(path.join(root, 'plugins/antigravity-extension/INSTALL.md'), 'utf8');

  assert.match(install, /VS Code-compatible/i);
  assert.match(install, /Open VSX/i);
  assert.match(install, /direct VSIX/i);
  assert.match(install, /Do not say: "Published in the Antigravity Marketplace"/);
  assert.match(install, /thumbgate@latest/);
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
  assert.match(actions, /thumbgate@latest/);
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
  assert.match(publishWorkflow, /@vscode\/vsce@[\d.]+ publish .*--oidc/);
  assert.match(publishWorkflow, /Verify marketplace publishing credentials/);
  assert.match(publishWorkflow, /Missing marketplace publish secrets/);
  assert.match(publishWorkflow, /IDE Marketplace Publish Skipped/);
  assert.match(publishWorkflow, /publish_ready=false/);
  assert.match(publishWorkflow, /publish_ready == 'true'/);
  assert.match(publishWorkflow, /PUBLISH_IDE_MARKETPLACE_REQUIRED/);
  assert.doesNotMatch(publishWorkflow, /IDE Marketplace Publish Blocked/);
  assert.match(publishWorkflow, /npm run build:vscode-extension/);
  assert.match(publishWorkflow, /ovsx publish/);
  assert.match(publishWorkflow, /@vscode\/vsce(@[\d.]+)? publish/);
});

test('a merge without a version bump does not replace the VSIX already published for that version', () => {
  const workflow = fs.readFileSync(path.join(root, '.github/workflows/publish-ide-marketplace.yml'), 'utf8');
  assert.doesNotMatch(workflow, /--clobber/);
  assert.match(workflow, /already on the v\$\{VERSION\} release; leaving it unchanged/);
  assert.match(workflow, /gh release download "v\$\{VERSION\}" --pattern/, 'the marketplaces get the retained file');
  const waits = workflow.indexOf('Wait for the ThumbGate build this extension starts');
  const stores = Math.min(workflow.indexOf('npx --yes ovsx publish'), workflow.indexOf('npx --yes @vscode/vsce'));
  assert.ok(waits > 0 && waits < workflow.indexOf('gh release upload'), 'the release gets no file before the build it starts is up');
  assert.ok(workflow.indexOf('gh release download') < stores, 'the retained file comes before both stores');
  assert.doesNotMatch(workflow.slice(waits, workflow.indexOf('run: |', waits)), /\bif:/, 'it waits even when the stores are skipped');
});
