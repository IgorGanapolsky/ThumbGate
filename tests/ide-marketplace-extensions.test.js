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
  assert.match(extension, /thumbgate@latest/);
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

    assert.deepEqual(mcp, {
      servers: {
        thumbgate: {
          command: 'npx',
          args: ['--yes', '--package', 'thumbgate@latest', 'thumbgate', 'serve'],
        },
      },
    });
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

test('Kiro and compatible editors receive the actual extension version and a runnable MCP command', async () => {
  const manifest = readJson('plugins/vscode-extension/package.json');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'thumbgate-kiro-'));
  const extensionPath = require.resolve('../plugins/vscode-extension/src/extension.js');
  const Module = require('node:module');
  const originalLoad = Module._load;
  let provider;
  const calls = [];
  const notifications = [];
  let init;
  let failure;
  const stub = {
    env: { appName: 'Kiro', uriScheme: 'kiro' },
    workspace: { workspaceFolders: [{ uri: { fsPath: tmp } }], asRelativePath: file => path.relative(tmp, file) },
    commands: { registerCommand(id, fn) { if (id === 'thumbgate.initWorkspace') init = fn; } },
    window: {
      showQuickPick: async choices => choices.at(-1),
      showInformationMessage(message) { notifications.push(['info', message]); },
      showErrorMessage(message) { notifications.push(['error', message]); },
    },
    lm: { registerMcpServerDefinitionProvider(id, p) { assert.equal(id, 'thumbgate'); provider = p; } },
    McpStdioServerDefinition: class {
      constructor(label, command, args, env, version) {
        Object.assign(this, { label, command, args, env, version });
      }
    },
  };
  try {
    Module._load = function (request, parent, isMain) {
      if (request === 'vscode') return stub;
      if (request === 'node:child_process' && parent.filename === extensionPath) {
        return { execFile(command, args, options, done) {
          calls.push({ command, args, cwd: options.cwd });
          if (!failure && args.at(-1) === 'init') {
            require('../scripts/feedback-paths').ensureThumbgateIgnored(options.cwd, { isGitRepo: () => true });
          }
          done(failure, '', '');
        } };
      }
      if (request === 'node:os' && parent.filename === extensionPath) return { homedir: () => tmp };
      return originalLoad.call(this, request, parent, isMain);
    };
    delete require.cache[extensionPath];
    const ext = require(extensionPath);
    ext.activate({ subscriptions: [] });
    const definition = () => provider.provideMcpServerDefinitions()[0];
    assert.equal(definition().label, 'ThumbGate');
    assert.equal(definition().version, manifest.version);
    assert.equal(definition().command, 'npx');
    assert.deepEqual(definition().args, ['--yes', '--package', 'thumbgate@latest', 'thumbgate', 'serve']);
    const shim = path.join(tmp, '.thumbgate', 'bin', 'thumbgate-hook');
    fs.mkdirSync(path.dirname(shim), { recursive: true });
    fs.writeFileSync(shim, '', { mode: 0o700 });
    if (process.platform !== 'win32') {
      assert.equal(definition().command, shim);
      assert.deepEqual(definition().args, ['serve']);
    }
    const config = path.join(tmp, '.kiro', 'settings', 'mcp.json');
    assert.equal(ext.workspaceMcpPath(), config);
    fs.mkdirSync(path.dirname(config), { recursive: true });
    const other = { command: 'existing' };
    fs.writeFileSync(config, JSON.stringify({ mcpServers: { other } }));
    await init();
    assert.deepEqual(calls, [{ command: definition().command, args: [...definition().args.slice(0, -1), 'init'], cwd: tmp }]);
    assert.equal(notifications.length, 1);
    assert.equal(notifications[0][0], 'info');
    assert.deepEqual(JSON.parse(fs.readFileSync(config, 'utf8')), {
      mcpServers: { other, thumbgate: { command: 'thumbgate', args: ['serve'] } },
    });
    assert.equal(ext.writeWorkspaceMcpConfig(), config);
    failure = new Error('init failed');
    await init();
    assert.equal(calls.length, 2);
    assert.deepEqual(notifications.map(([kind]) => kind), ['info', 'error']);
    assert.match(notifications[1][1], /initialization failed/i);
    const custom = JSON.stringify({ mcpServers: { thumbgate: other } });
    fs.writeFileSync(config, custom);
    assert.throws(() => ext.writeWorkspaceMcpConfig(), /already has/);
    assert.equal(fs.readFileSync(config, 'utf8'), custom);
    // Project initialization must not replace a custom server or run its command.
    failure = undefined;
    await init();
    assert.equal(fs.readFileSync(config, 'utf8'), custom);
    assert.equal(calls.length, 3);
    assert.deepEqual(calls.at(-1), calls[0]);
    assert.match(notifications.at(-1)[1], /existing workspace/i);

    // A new workspace must not shadow Kiro's user-level launcher or disabled entry.
    const project = path.join(tmp, 'project');
    fs.mkdirSync(project);
    stub.workspace.workspaceFolders[0].uri.fsPath = project;
    const projectConfig = ext.workspaceMcpPath();
    for (const disabled of [false, true]) {
      const personal = JSON.stringify({ mcpServers: { thumbgate: { command: shim, args: ['serve'], disabled } } });
      fs.writeFileSync(config, personal);
      await init();
      assert.equal(fs.existsSync(projectConfig), false);
      assert.equal(fs.readFileSync(config, 'utf8'), personal);
      assert.equal(calls.at(-1).cwd, project);
      assert.match(fs.readFileSync(path.join(project, '.gitignore'), 'utf8'), /^\.thumbgate\/$/m);
      assert.match(notifications.at(-1)[1], /user settings/i);
    }
    assert.equal(calls.length, 5);
    fs.writeFileSync(config, '{invalid');
    await init();
    assert.equal(notifications.at(-1)[0], 'error');
    assert.doesNotMatch(notifications.at(-1)[1], /invalid/);
    assert.equal(fs.existsSync(projectConfig), false);
    fs.mkdirSync(path.dirname(projectConfig), { recursive: true });
    fs.writeFileSync(projectConfig, custom);
    await init();
    assert.match(notifications.at(-1)[1], /existing workspace/i);
    assert.equal(fs.readFileSync(projectConfig, 'utf8'), custom);
    fs.writeFileSync(projectConfig, '{"mcpServers":[]}');
    await init();
    assert.equal(notifications.at(-1)[0], 'error');
    assert.match(notifications.at(-1)[1], /MCP/);
    stub.workspace.workspaceFolders[0].uri.fsPath = tmp;
    await init();
    assert.equal(notifications.at(-1)[0], 'error');
    assert.doesNotMatch(notifications.at(-1)[1], /invalid/);
    assert.equal(calls.length, 6);
    assert.equal(fs.readFileSync(config, 'utf8'), '{invalid');
    stub.env = { appName: 'Visual Studio Code', uriScheme: 'vscode' };
    assert.equal(ext.workspaceMcpPath(), path.join(tmp, '.vscode', 'mcp.json'));
    assert.equal(definition().command, 'npx');
    assert.equal(definition().version, manifest.version);

    const vsConfig = ext.workspaceMcpPath();
    fs.mkdirSync(path.dirname(vsConfig));
    const pinned = '{"servers":{"thumbgate":{"command":"pinned","args":["serve"]}}}';
    for (const text of [pinned, '{// local pin\n"servers": {"thumbgate": {"command":"pinned",},},}']) {
      fs.writeFileSync(vsConfig, text);
      await init();
      assert.equal(fs.readFileSync(vsConfig, 'utf8'), text);
      assert.equal(calls.at(-1).command, 'npx');
      assert.equal(calls.at(-1).args.at(-1), 'init');
      assert.match(notifications.at(-1)[1], /existing workspace/i);
    }
    assert.equal(calls.length, 8);
    const url = 'https://example.test/path/*literal*/?q=","}';
    for (const source of [
      '{"inputs": [/* keep */],}',
      '{"nested":{"servers":{}}, /* keep */ "servers": {"other":{"url":' + JSON.stringify(url) + '},},}',
    ]) {
      fs.writeFileSync(vsConfig, source);
      await init();
      assert.equal(notifications.at(-1)[0], 'info');
      const updated = fs.readFileSync(vsConfig, 'utf8');
      assert.ok(updated.includes('/* keep */'));
      const parsed = JSON.parse(updated.replace('/* keep */', '').replaceAll(',}', '}'));
      assert.equal(parsed.servers.thumbgate.command, 'npx');
      if (source.includes('other')) {
        assert.equal(parsed.servers.other.url, url);
        assert.deepEqual(parsed.nested.servers, {});
      }
    }
    assert.equal(calls.length, 10);
    for (const source of ['{"servers": []}', '{"servers":{,}}', '{"a":1,,}', '{"servers":{"other":{}, /* keep */ ,}}', '{"servers": { /* unfinished', 'null']) {
      fs.writeFileSync(vsConfig, source);
      await init();
      assert.equal(notifications.at(-1)[0], 'error');
      assert.equal(fs.readFileSync(vsConfig, 'utf8'), source);
    }
    fs.unlinkSync(vsConfig);
    fs.mkdirSync(vsConfig);
    await init();
    assert.equal(notifications.at(-1)[0], 'error');
    assert.ok(!notifications.at(-1)[1].includes(tmp));
    stub.workspace.workspaceFolders = [];
    await init();
    assert.equal(notifications.at(-1)[0], 'error');
    assert.match(notifications.at(-1)[1], /workspace folder/i);
    assert.equal(calls.length, 10);

    if (process.platform !== 'win32') {
      stub.env = { appName: 'Kiro', uriScheme: 'kiro' };
      stub.workspace.workspaceFolders = [{ uri: { fsPath: project } }];
      fs.unlinkSync(projectConfig);
      const original = JSON.stringify({ mcpServers: { other } });
      fs.writeFileSync(config, original);
      stub.window.showQuickPick = async () => undefined;
      await init();
      assert.equal(calls.length, 10);
      assert.equal(fs.readFileSync(config, 'utf8'), original);
      assert.equal(fs.existsSync(projectConfig), false);

      stub.window.showQuickPick = async choices => choices[0];
      await init();
      assert.deepEqual(JSON.parse(fs.readFileSync(config, 'utf8')).mcpServers, {
        other, thumbgate: { command: definition().command, args: definition().args },
      });
      assert.equal(fs.existsSync(projectConfig), false);
      assert.deepEqual(calls.at(-1), { command: shim, args: ['init'], cwd: project });
      assert.match(notifications.at(-1)[1], /user settings/i);
      assert.ok(!notifications.at(-1)[1].includes(tmp));

      // A personal pin created while the picker was open must win.
      fs.writeFileSync(config, original);
      stub.window.showQuickPick = async choices => {
        fs.writeFileSync(config, custom);
        return choices.at(-1);
      };
      await init();
      assert.equal(fs.readFileSync(config, 'utf8'), custom);
      assert.equal(fs.existsSync(projectConfig), false);
    }
  } finally {
    Module._load = originalLoad;
    delete require.cache[extensionPath];
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
