#!/usr/bin/env node
'use strict';
const {execFileSync} = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const {build} = require('./build-claude-plugin-dist');

function release(output) {
  const out = path.resolve(output);
  fs.mkdirSync(out,{recursive:true});
  if (fs.readdirSync(out).length) throw new Error('Choose an empty output directory');
  const work = fs.mkdtempSync(path.join(os.tmpdir(),'thumbgate-pack-'));
  try {
    const {version} = build(path.join(work,'package'));
    const file = path.join(out,'thumbgate-'+version+'.tgz');
    fs.chmodSync(path.join(work,'package/bin/cli.js'),0o755);
    execFileSync('tar',['-czf',file,'-C',work,'package'],{env:{...process.env,COPYFILE_DISABLE:'1'}});
    const sha = crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
    fs.writeFileSync(file+'.sha256',sha+'\n');
    fs.writeFileSync(path.join(out,'latest.txt'),version+' '+sha+'\n');
    return {version,sha,file};
  } finally { fs.rmSync(work,{recursive:true,force:true}); }
}
module.exports = {release};
if (require.main===module) console.log(release(process.argv[2] || 'out'));
