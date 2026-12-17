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

function readMcpConfig(filePath) {
  let source;
  try {
    source = fs.readFileSync(filePath, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return { config: {} };
    throw error;
  }
  // VS Code accepts JSONC. Keep offsets intact and quoted strings (including URLs) literal.
  const json = isKiro() ? source : source
    .replace(/"(?:[^"\\]|\\.)*"|\/\/[^\r\n]*|\/\*[\s\S]*?\*\//g, token => token[0] === '/' ? ' '.repeat(token.length) : token)
    .replace(/"(?:[^"\\]|\\.)*"|,(?=\s*[}\]])/g, (token, index, text) => {
      if (token !== ',') return token;
      // A lone comma in an empty container is invalid even in JSONC.
      const previous = text.slice(0, index).trimEnd().at(-1);
      return previous === '{' || previous === '[' ? ',' : ' ';
    });
  const config = JSON.parse(json);
  if (!config || typeof config !== 'object' || Array.isArray(config)) throw new Error('Invalid MCP configuration');
  return { config, source, json };
}

function addVSCodeServer({ config, source, json }, entry) {
  // Insert just one member so all existing comments and formatting survive.
  const hasServers = Object.hasOwn(config, 'servers');
  const server = { [SERVER_NAME]: entry };
  const member = JSON.stringify(hasServers ? server : { servers: server }).slice(1, -1);
  const comma = Object.keys(hasServers ? config.servers : config).length ? ',' : '';
  let offset = json.indexOf('{') + 1;
  if (hasServers) {
    let depth = 0;
    const matches = [];
    for (const token of json.matchAll(/"(?:[^"\\]|\\.)*"|[{}]/g)) {
      if (token[0] === '{') depth++;
      else if (token[0] === '}') depth--;
      else if (depth === 1 && JSON.parse(token[0]) === 'servers') {
        const keyEnd = token.index + token[0].length;
        const start = json.slice(keyEnd).match(/^\s*:\s*\{/);
        if (start) matches.push(keyEnd + start[0].length);
      }
    }
    if (matches.length !== 1) throw new Error('Ambiguous MCP server list');
    offset = matches[0];
  }
  return source.slice(0, offset) + member + comma + source.slice(offset);
}

function serverList(config, key) {
  const servers = config[key] === undefined ? {} : config[key];
  if (!servers || typeof servers !== 'object' || Array.isArray(servers)) throw new Error('Invalid MCP server list');
  return servers;
}

function writeWorkspaceMcpConfig(filePath = workspaceMcpPath(), entry = thumbgateMcpServerConfig()) {
  if (!filePath) {
    throw new Error('Open a workspace folder before installing ThumbGate MCP.');
  }
  const document = readMcpConfig(filePath);
  const { config } = document;
  const key = isKiro() ? 'mcpServers' : 'servers';
  const servers = serverList(config, key);
  if (SERVER_NAME in servers) {
    const current = servers[SERVER_NAME];
    if (current?.command === entry.command && JSON.stringify(current.args) === JSON.stringify(entry.args)) return filePath;
    throw new Error('ThumbGate already has an MCP entry. Review it before replacing it.');
  }
  const updated = !isKiro() && document.source
    ? addVSCodeServer(document, entry)
    : JSON.stringify({ ...config, [key]: { ...servers, [SERVER_NAME]: entry } }, null, 2) + '\n';
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, updated, 'utf8');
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

function existingSettings(filePath) {
  const scopes = [[filePath, 'workspace']];
  // A same-name workspace entry would shadow a Kiro user's launcher or opt-out.
  if (isKiro()) scopes.push([workspaceMcpPath(os.homedir()), 'user']);
  for (const [file, scope] of scopes) {
    const servers = serverList(readMcpConfig(file).config, isKiro() ? 'mcpServers' : 'servers');
    if (Object.hasOwn(servers, SERVER_NAME)) return scope;
  }
  return null;
}

async function initWorkspace() {
  const root = workspaceRoot();
  const filePath = workspaceMcpPath(root);
  if (!filePath) {
    vscode.window.showErrorMessage('Open a workspace folder before initializing ThumbGate.');
    return;
  }
  let existing;
  let personal = false;
  try {
    existing = existingSettings(filePath);
    const runtime = thumbgateCommand(['serve']);
    if (!existing && isKiro() && path.isAbsolute(runtime.command)) {
      const choice = await vscode.window.showQuickPick([
        { label: 'Use the local launcher in user settings', description: 'Use the extension runtime unless a workspace overrides it', personal: true },
        { label: 'Use the CLI in this workspace', description: 'Uses thumbgate on PATH, which may be a different version', personal: false },
      ], { placeHolder: 'Choose where to configure ThumbGate MCP' });
      if (!choice) return;
      // Settings can change while the picker is open.
      existing = existingSettings(filePath);
      personal = !existing && choice.personal;
    }
    if (personal) writeWorkspaceMcpConfig(workspaceMcpPath(os.homedir()), runtime);
    else if (!existing) writeWorkspaceMcpConfig(filePath);
  } catch {
    vscode.window.showErrorMessage('ThumbGate could not configure MCP. Check mcp.json syntax, server settings and file permissions, then retry Init Workspace.');
    return;
  }
  const relative = existing ? `existing ${existing} settings` : vscode.workspace.asRelativePath(filePath);
  const location = personal ? 'Kiro user settings' : relative;
  // The MCP entry alone does not initialize project state or ignore local feedback logs.
  const result = await runThumbgate(['init'], root);
  if (!result.ok) {
    vscode.window.showErrorMessage(`ThumbGate initialization failed. Check the CLI and retry Init Workspace. The MCP entry is in ${location}.`);
    return;
  }
  if (personal) {
    vscode.window.showInformationMessage('Kiro user settings now use the local ThumbGate launcher. Check the connection in the MCP panel.');
    return;
  }
  if (isKiro()) {
    const message = existing
      ? `Kiro kept your ${relative}. Check the ThumbGate entry in the MCP panel.`
      : `Kiro configuration written to ${relative}. Check the ThumbGate connection in the MCP panel. The thumbgate CLI must be on PATH.`;
    vscode.window.showInformationMessage(message);
    return;
  }
  if (existing) {
    vscode.window.showInformationMessage('ThumbGate kept your existing workspace settings. Check the entry in MCP: List Servers.');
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
