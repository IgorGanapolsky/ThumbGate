'use strict';

const fs = require('node:fs');
const path = require('node:path');
const cp = require('node:child_process');
const vscode = require('vscode');

const SERVER_NAME = 'thumbgate';
const VERSION = require('../package.json').version;
const RUNTIME = path.resolve(__dirname, '..', 'runtime', 'bin', 'cli.js');
const DASHBOARD_URL = 'https://thumbgate.ai/dashboard?utm_source=vscode&utm_medium=extension&utm_campaign=dashboard';
const PRO_URL = 'https://thumbgate.ai/checkout/pro?utm_source=vscode&utm_medium=extension&utm_campaign=pro_follow_on&plan_id=pro';
const GUIDE_URL = 'https://thumbgate.ai/guide?utm_source=vscode&utm_medium=extension&utm_campaign=setup';

// Prefer the extension host's runtime, including on remote workspaces. Older
// hosts may use a local Node installation. Never resolve a CLI from the project.
function launch(args) {
  const [major, minor] = process.versions.node.split('.').map(Number);
  const useHost = major > 22 || (major === 22 && minor >= 13);
  const env = { THUMBGATE_NO_AUTO_UPDATE: '1', THUMBGATE_NO_DELEGATE: '1' };
  if (useHost && process.versions.electron) env.ELECTRON_RUN_AS_NODE = '1';
  return { command: useHost ? process.execPath : 'node', args: [RUNTIME, ...args], env };
}

function thumbgateMcpServerConfig() {
  return launch(['serve']);
}

function vscodeMcpServerDefinition() {
  if (typeof vscode.McpStdioServerDefinition !== 'function') return null;
  const { command, args, env } = thumbgateMcpServerConfig();
  return new vscode.McpStdioServerDefinition('ThumbGate', command, args, env, VERSION);
}

function workspaceRoot() {
  return vscode.workspace.workspaceFolders?.[0]?.uri.fsPath || '';
}

function workspaceMcpPath(root = workspaceRoot()) {
  if (!root) return '';
  return path.join(root, '.vscode', 'mcp.json');
}

function readJsonIfPresent(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return {};
  // Preserve an existing file if it isn't plain JSON (for example, JSONC).
  const value = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  const isObject = (item) => item && typeof item === 'object' && !Array.isArray(item);
  if (!isObject(value) || ('servers' in value && !isObject(value.servers))) {
    throw new Error('Invalid workspace server configuration. No changes were made.');
  }
  return value;
}

function writeWorkspaceMcpConfig(filePath = workspaceMcpPath()) {
  if (!filePath) {
    throw new Error('Open a workspace folder before installing ThumbGate MCP.');
  }
  const config = readJsonIfPresent(filePath);
  config.servers = config.servers || {};
  config.servers[SERVER_NAME] = thumbgateMcpServerConfig();
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${JSON.stringify(config, null, 2)}\n`, 'utf8');
  return filePath;
}

function runThumbgate(args, cwd = workspaceRoot()) {
  return new Promise((resolve) => {
    const runtime = launch(args);
    cp.execFile(runtime.command, runtime.args, {
      env: { ...process.env, ...runtime.env },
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

async function initWorkspace() {
  try {
    const filePath = writeWorkspaceMcpConfig();
    const result = await runThumbgate(['init', '--no-demo', '--no-memory-tool']);
    if (!result.ok) {
      vscode.window.showErrorMessage('MCP configuration written. ThumbGate setup failed. ' + (result.stderr || result.message));
      return;
    }
    const relative = vscode.workspace.asRelativePath(filePath);
    vscode.window.showInformationMessage(`ThumbGate MCP installed in ${relative}. Start it from MCP: List Servers.`);
  } catch (error) {
    vscode.window.showErrorMessage('ThumbGate setup failed. ' + error.message);
  }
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
  if (!fs.existsSync(RUNTIME)) {
    vscode.window.showErrorMessage('ThumbGate runtime is missing. Reinstall the complete ThumbGate VSIX.');
    return;
  }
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
