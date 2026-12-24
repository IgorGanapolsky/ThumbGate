'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {execFileSync} = require('node:child_process');

function shellQuote(value) {
  return "'" + String(value).replace(/'/g, "'\\''") + "'";
}
function runtimePrefixDir(prefixDir) {
  return prefixDir || path.join(os.homedir(), '.local');
}
function installedRuntimeBin(prefixDir) {
  return path.join(runtimePrefixDir(prefixDir), 'bin', 'thumbgate');
}
function publishedCliArgs(_version, commandArgs = []) {
  return commandArgs.map(String);
}
// Shared project configuration must resolve HOME on the receiving machine.
function publishedCliShellCommand(version, commandArgs = [], options = {}) {
  const file=options.prefixDir ? shellQuote(installedRuntimeBin(options.prefixDir)) : '"$HOME/.local/bin/thumbgate"';
  const args=publishedCliArgs(version,commandArgs).map(shellQuote).join(' ');
  return 'if [ -x '+file+' ]; then exec '+file+' '+args+'; elif command -v thumbgate >/dev/null 2>&1; then exec thumbgate '+args+'; else echo "Install ThumbGate from https://thumbgate.ai/install and put thumbgate on PATH" >&2; exit 2; fi';
}
function runPublishedCli(version, commandArgs = [], options = {}) {
  const file=installedRuntimeBin(options.prefixDir);
  const cmd=fs.existsSync(file) || options.prefixDir ? file : 'thumbgate';
  return execFileSync(cmd,publishedCliArgs(version,commandArgs),{
    encoding:'utf8',stdio:['ignore','pipe','pipe'],timeout:options.timeout || 8000,
  });
}
function runPublishedCliHelp(version,options={}) { return runPublishedCli(version,['help'],options); }
module.exports={publishedCliArgs,publishedCliShellCommand,installedRuntimeBin,runtimePrefixDir,runPublishedCli,runPublishedCliHelp};
