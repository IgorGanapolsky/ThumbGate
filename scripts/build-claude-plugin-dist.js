#!/usr/bin/env node
'use strict';

// A single runtime for host plugins and the downloadable CLI. Only tracked,
// explicitly allowed files are eligible. No lifecycle scripts or downloads.
const fs = require('node:fs');
const path = require('node:path');
const {execFileSync} = require('node:child_process');
const ROOT = path.join(__dirname, '..');
const PLUGIN_DEPENDENCIES = Object.freeze([]);

function pluginPackageJson(pkg) {
  const {name, version, description, license, homepage, repository, bin} = pkg;
  if (name !== 'thumbgate' || !/^\d+\.\d+\.\d+$/.test(version) || bin?.thumbgate !== 'bin/cli.js') {
    throw new Error('Expected a versioned ThumbGate release with a CLI entry point');
  }
  return {name, version, description, license, homepage, repository, bin,
    private: true, contentPolicy: pkg.contentPolicy, engines: {node: '>=22.13.0'}, dependencies: {}, thumbgatePortable: 1};
}

function packedFiles(root = ROOT) {
  const {files} = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  const keep = new Set(files.filter(f => !f.startsWith('!') && !f.endsWith('/')));
  const dirs = files.filter(f => f.endsWith('/') && !f.startsWith('!'));
  const skip = files.filter(f => f.startsWith('!')).map(f => f.slice(1));
  const tracked = execFileSync('git', ['ls-files','-z','--cached'], {cwd:root, encoding:'utf8', maxBuffer:16*1024*1024});
  return tracked.split('\0').filter(f => {
    if (!f || (!keep.has(f) && !dirs.some(d => f.startsWith(d)))) return false;
    if (skip.some(s => s.endsWith('/') ? f.startsWith(s) : path.matchesGlob(f, s))) return false;
    if (/^(?:\.agents\/|marketing\/|docs\/|evals\/|\.github\/|tests\/)/.test(f)) return false;
    if (/^public\//.test(f) && !/^public\/(?:install\.sh|dashboard\.html|js\/|favicon\.ico|thumbgate-(?:logo|icon)\.png)/.test(f)) return false;
    if (/^(?:glama.json|server.json|smithery.yaml|CONTRIBUTING.md|package.json)$/.test(f)) return false;
    return !/(?:^|\/)(?:\.env(?:\..*)?|.*\.(?:key|pem|db|sqlite|sqlite3|pyc)|node_modules|\.git)(?:$|\/)/i.test(f);
  }).sort();
}

function build(output,{root=ROOT}={}) {
  const pkg = pluginPackageJson(JSON.parse(fs.readFileSync(path.join(root,'package.json'),'utf8')));
  const out = path.resolve(output);
  fs.mkdirSync(out,{recursive:true});
  if (fs.lstatSync(out).isSymbolicLink() || fs.readdirSync(out).length) throw new Error('An empty output directory is required');
  const files = packedFiles(root);
  for (const rel of files) {
    const src=path.resolve(root,rel), dest=path.join(out,rel);
    if (!src.startsWith(path.resolve(root)+path.sep) || !fs.lstatSync(src).isFile() ||
        fs.realpathSync(src) !== path.join(fs.realpathSync(root),rel)) throw new Error('Unsafe package path: '+rel);
    fs.mkdirSync(path.dirname(dest),{recursive:true});
    fs.copyFileSync(src,dest,fs.constants.COPYFILE_EXCL);
  }
  for(const rel of ['bin/cli.js','hooks/hooks.json','.claude-plugin/plugin.json','scripts/gates-engine.js']) {
    if(!fs.existsSync(path.join(out,rel))) throw new Error('Missing runtime file: '+rel);
  }
  const plugin=JSON.parse(fs.readFileSync(path.join(out,'.claude-plugin/plugin.json'),'utf8'));
  if (plugin.version!==pkg.version) throw new Error('Plugin and runtime versions differ');
  fs.writeFileSync(path.join(out,'package.json'),JSON.stringify(pkg,null,2)+'\n');
  return {outDir:out,files:files.length+1,version:pkg.version,dependencies:[]};
}
module.exports={build, packedFiles, pluginPackageJson, PLUGIN_DEPENDENCIES};
if(require.main===module) {
  if(!process.argv[2]) throw Error('Supply an empty destination directory');
  console.log(JSON.stringify(build(process.argv[2])));
}
