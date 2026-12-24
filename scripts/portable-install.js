'use strict';
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const {execFileSync} = require('node:child_process');

function validate(root,version) {
  const pkg = JSON.parse(fs.readFileSync(path.join(root,'package.json'),'utf8'));
  if (!/^\d+\.\d+\.\d+$/.test(version) || pkg.version!==version || pkg.name!=='thumbgate' ||
      pkg.thumbgatePortable!==1 || !pkg.private || pkg.bin?.thumbgate!=='bin/cli.js' ||
      ['dependencies','devDependencies','optionalDependencies','peerDependencies','scripts'].some(k=>Object.keys(pkg[k]||{}).length)) {
    throw new Error('Expected matching portable ThumbGate archive');
  }
  const home = fs.mkdtempSync(path.join(os.tmpdir(),'tg-smoke-'));
  try {
    const env = {HOME:home,USERPROFILE:home,PATH:process.env.PATH,CI:'true',THUMBGATE_NO_TELEMETRY:'1',THUMBGATE_NO_AUTO_UPDATE:'1'};
    const run=(arg,input='')=>execFileSync(process.execPath,['--no-global-search-paths',path.join(root,'bin/cli.js'),arg],
      {cwd:home,env,input,encoding:'utf8',timeout:30000}).trim();
    if(run('--version').split('\n').pop()!==version) throw new Error('Unexpected CLI version');
    const check=command=>JSON.parse(run('gate-check',JSON.stringify({tool_name:'Bash',tool_input:{command}})));
    const result=check('git push --force origin main').hookSpecificOutput;
    if(result?.permissionDecision!=='deny' || !result.permissionDecisionReason?.includes('GATE:force-push')) throw new Error('Gate smoke test failed');
    if(check('ls -la').hookSpecificOutput?.permissionDecision==='deny') throw new Error('Control failed');
  } finally { fs.rmSync(home,{recursive:true,force:true}); }
}
function activate(root,version,prefix) {
  if(!path.isAbsolute(prefix)) throw new Error('Choose an absolute installation prefix');
  const bin=path.join(prefix,'bin'), lib=path.join(prefix,'lib','thumbgate'), dest=path.join(bin,'thumbgate');
  fs.mkdirSync(bin,{recursive:true});
  fs.mkdirSync(lib,{recursive:true});
  let previous;
  try { previous=fs.readlinkSync(dest); }
  catch(e) { if(e.code!=='ENOENT') throw new Error('Existing executable left untouched at '+dest); }
  if (previous) {
    const rel=path.relative(lib,path.resolve(bin,previous));
    if(!/^\d+\.\d+\.\d+-[a-zA-Z0-9]+\/bin\/cli\.js$/.test(rel)) throw new Error('Unmanaged link left untouched at '+dest);
  }
  const dir=fs.mkdtempSync(path.join(lib,version+'-'));
  const temp=path.join(bin,'.thumbgate-'+path.basename(dir));
  try {
    fs.cpSync(root,dir,{recursive:true});
    const cli=path.join(dir,'bin','cli.js');
    fs.chmodSync(cli,0o755);
    validate(dir,version);
    if (previous) {
      fs.symlinkSync(cli,temp);
      if (fs.readlinkSync(dest)!==previous) throw new Error('Install target changed during validation');
      fs.renameSync(temp,dest);
    } else fs.symlinkSync(cli,dest);
  } catch(e) {
    fs.rmSync(dir,{force:true,recursive:true});
    throw e;
  } finally { fs.rmSync(temp,{force:true}); }
  return dest;
}
module.exports={activate,validate};
if(require.main===module) console.log(activate(path.join(__dirname,'..'),process.argv[2],process.argv[3]));
