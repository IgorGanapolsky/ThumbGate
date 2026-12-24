// Loads the real extension with a stand-in for the vscode module and runs its three npx commands.
const Module = require('module'), path = require('path');
const ext = path.resolve(process.argv[2]), ws = path.resolve(process.argv[3]);
const cmds = {}, log = (k) => (m) => console.log(`  [${k}] ${m}`);
const answer = process.argv[4] || 'agent ran the wrong migration';
const stub = {
  workspace: { workspaceFolders: [{ uri: { fsPath: ws } }], asRelativePath: (p) => path.relative(ws, p) },
  window: { showInputBox: async () => answer, showInformationMessage: log('info'), showErrorMessage: log('error'),
    createOutputChannel: () => ({ clear() {}, appendLine: log('output'), show() {} }) },
  commands: { registerCommand: (n, f) => (cmds[n] = f, {}) }, env: {}, Uri: {}, lm: {},
};
const load = Module._load; Module._load = function (r, ...a) { return r === 'vscode' ? stub : load.call(this, r, ...a); };
require('fs').mkdirSync(ws, { recursive: true });
require(ext).activate({ subscriptions: { push() {} } });
(async () => { console.log(process.platform, process.version);
  for (const c of process.argv[5] ? ['thumbgate.captureNegative'] : ['thumbgate.captureNegative', 'thumbgate.showStats', 'thumbgate.initWorkspace']) { console.log(c); await cmds[c](); } })();
