'use strict';

const fs = require('node:fs');
const path = require('node:path');
const cp = require('node:child_process');
const vscode = require('vscode');
const os = require('node:os');
const { version } = require('../package.json');

const SERVER_NAME = 'thumbgate';
const DASHBOARD_URL = 'https://thumbgate.ai/dashboard?utm_source=vscode&utm_medium=extension&utm_campaign=dashboard';
const PRO_URL = 'https://thumbgate.ai/checkout/pro?utm_source=vscode&utm_medium=extension&utm_campaign=pro_follow_on&plan_id=pro';
const GUIDE_URL = 'https://thumbgate.ai/guide?utm_source=vscode&utm_medium=extension&utm_campaign=setup';

function isKiro() {
  return vscode.env?.uriScheme === 'kiro' || /^kiro\b/i.test(vscode.env?.appName || '');
}

function thumbgateCommand(args) {
  // Kiro can use the same verified runtime and background updater as the hooks.
  if (isKiro() && process.platform !== 'win32') {
    const shim = path.join(os.homedir(), '.thumbgate', 'bin', 'thumbgate-hook');
    try {
      fs.accessSync(shim, fs.constants.X_OK);
      if (fs.statSync(shim).isFile()) return { command: shim, args };
    } catch { /* No local runtime installed. */ }
  }
  return { command: 'npx', args: ['--yes', '--package', 'thumbgate@latest', 'thumbgate', ...args] };
}

function thumbgateMcpServerConfig() {
  // Shared workspace files must stay portable across machines.
  return isKiro() ? { command: 'thumbgate', args: ['serve'] } : thumbgateCommand(['serve']);
}

function vscodeMcpServerDefinition() {
  if (typeof vscode.McpStdioServerDefinition !== 'function') {
    return null;
  }
  const { command, args } = thumbgateCommand(['serve']);
  return new vscode.McpStdioServerDefinition('ThumbGate', command, args, {}, version);
}

function workspaceRoot() {
  return vscode.workspace.workspaceFolders?.[0]?.uri.fsPath || '';
}

function workspaceMcpPath(root = workspaceRoot()) {
  if (!root) return '';
  return isKiro() ? path.join(root, '.kiro', 'settings', 'mcp.json') : path.join(root, '.vscode', 'mcp.json');
}

function readJsonIfPresent(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return {};
  const config = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  if (!config || typeof config !== 'object' || Array.isArray(config)) throw new Error('Invalid MCP configuration');
  return config;
}

function serverList(config, key) {
  const servers = config[key] === undefined ? {} : config[key];
  if (!servers || typeof servers !== 'object' || Array.isArray(servers)) throw new Error('Invalid MCP server list');
  return servers;
}

function writeWorkspaceMcpConfig(filePath = workspaceMcpPath()) {
  if (!filePath) {
    throw new Error('Open a workspace folder before installing ThumbGate MCP.');
  }
  const config = readJsonIfPresent(filePath);
  const key = isKiro() ? 'mcpServers' : 'servers';
  const servers = serverList(config, key);
  config[key] = servers;
  const entry = thumbgateMcpServerConfig();
  if (SERVER_NAME in servers) {
    const current = servers[SERVER_NAME];
    if (current?.command === entry.command && JSON.stringify(current.args) === JSON.stringify(entry.args)) return filePath;
    throw new Error('ThumbGate already has an MCP entry. Review it before replacing it.');
  }
  servers[SERVER_NAME] = entry;
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${JSON.stringify(config, null, 2)}\n`, 'utf8');
  return filePath;
}

function runThumbgate(args, cwd = workspaceRoot()) {
  return new Promise((resolve) => {
    const runtime = thumbgateCommand(args);
    cp.execFile(runtime.command, runtime.args, {
      cwd: cwd || process.cwd(),
      timeout: 60000,
      windowsHide: true,
    }, (error, stdout, stderr) => {
      resolve({
        ok: !error,
        stdout: stdout || '',
        stderr: stderr || '',
        message: error?.message || '',
      });
    });
  });
}

async function promptFeedback(kind) {
  const label = kind === 'up' ? 'positive feedback' : 'negative feedback';
  const context = await vscode.window.showInputBox({
    title: `ThumbGate: Capture ${label}`,
    prompt: 'Describe the concrete agent action and what should be reinforced or blocked next time.',
    ignoreFocusOut: true,
  });
  if (!context) return;
  const result = await runThumbgate(['capture', `--feedback=${kind}`, `--context=${context}`]);
  const output = (result.stdout || result.stderr || result.message).trim();
  if (result.ok) {
    vscode.window.showInformationMessage(`ThumbGate captured ${label}.`);
  } else {
    vscode.window.showErrorMessage(`ThumbGate capture failed: ${output || 'unknown error'}`);
  }
}

async function showStats() {
  const result = await runThumbgate(['stats']);
  const output = (result.stdout || result.stderr || result.message || 'No ThumbGate stats available.').trim();
  const channel = vscode.window.createOutputChannel('ThumbGate');
  channel.clear();
  channel.appendLine(output);
  channel.show(true);
}

function existingKiroSettings(filePath) {
  if (!isKiro() || !filePath) return null;
  // A same-name workspace entry would shadow a user's launcher or opt-out.
  for (const [file, scope] of [[filePath, 'workspace'], [workspaceMcpPath(os.homedir()), 'user']]) {
    const servers = serverList(readJsonIfPresent(file), 'mcpServers');
    if (Object.hasOwn(servers, SERVER_NAME)) return scope;
  }
  return null;
}

async function initWorkspace() {
  const root = workspaceRoot();
  const filePath = workspaceMcpPath(root);
  const existing = existingKiroSettings(filePath);
  if (!existing) writeWorkspaceMcpConfig(filePath);
  const relative = existing ? `existing ${existing} settings` : vscode.workspace.asRelativePath(filePath);
  // The MCP entry alone does not initialize project state or ignore local feedback logs.
  const result = await runThumbgate(['init'], root);
  if (!result.ok) {
    vscode.window.showErrorMessage(`ThumbGate initialization failed. Check the CLI and retry Init Workspace. The MCP entry is in ${relative}.`);
    return;
  }
  if (isKiro()) {
    const message = existing
      ? `Kiro kept your ${relative}. Check the ThumbGate entry in the MCP panel.`
      : `Kiro configuration written to ${relative}. Check the ThumbGate connection in the MCP panel. The thumbgate CLI must be on PATH.`;
    vscode.window.showInformationMessage(message);
    return;
  }
  vscode.window.showInformationMessage(`ThumbGate MCP installed in ${relative}. Start it from MCP: List Servers.`);
}

function registerMcpProvider(context) {
  if (!vscode.lm?.registerMcpServerDefinitionProvider) return;
  context.subscriptions.push(vscode.lm.registerMcpServerDefinitionProvider(SERVER_NAME, {
    provideMcpServerDefinitions() {
      const definition = vscodeMcpServerDefinition();
      return definition ? [definition] : [];
    },
    resolveMcpServerDefinition(server) {
      return server;
    },
  }));
}

function activate(context) {
  registerMcpProvider(context);
  context.subscriptions.push(
    vscode.commands.registerCommand('thumbgate.initWorkspace', initWorkspace),
    vscode.commands.registerCommand('thumbgate.openDashboard', () => vscode.env.openExternal(vscode.Uri.parse(DASHBOARD_URL))),
    vscode.commands.registerCommand('thumbgate.capturePositive', () => promptFeedback('up')),
    vscode.commands.registerCommand('thumbgate.captureNegative', () => promptFeedback('down')),
    vscode.commands.registerCommand('thumbgate.showStats', showStats),
    vscode.commands.registerCommand('thumbgate.upgradePro', () => vscode.env.openExternal(vscode.Uri.parse(PRO_URL))),
  );
}

function deactivate() {}

module.exports = {
  activate,
  deactivate,
  thumbgateMcpServerConfig,
  workspaceMcpPath,
  writeWorkspaceMcpConfig,
  GUIDE_URL,
  PRO_URL,
};
