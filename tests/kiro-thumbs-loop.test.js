'use strict';const test=require('node:test');const assert=require('node:assert');
const fs=require('node:fs');const os=require('node:os');const path=require('node:path');
const m=require('../scripts/kiro-thumbs-loop');
test('capture typed thumbs to feedback-log with ack+tags',()=>{const d=fs.mkdtempSync(path.join(os.tmpdir(),'tg-'));
 const r=m.captureSignal({prompt:'👍',projectDir:d,lastReply:'done',toolCalls:[{name:'Bash',command:'git push'}]});
 assert.equal(r.signal,'up');assert.match(r.ack,/stored a thumbs up/);
 assert.ok(r.tags.includes('reply:claimed-done-no-proof'));
 assert.equal(JSON.parse(fs.readFileSync(path.join(d,'.thumbgate/feedback-log.jsonl'),'utf8')).signal,'up');});
test('implicit weaker, decay scores, 5-line context',()=>{assert.equal(m.classifyPrompt('are you sure?').weight,0.3);
 const now=new Date();const recs=[{ts:now.toISOString(),signal:'down',weight:1,tags:['a']},
 {ts:new Date(now-14*864e5).toISOString(),signal:'down',weight:1,tags:['b']}];
 assert.ok(m.tagScores(recs,now)[0].score<-0.9);assert.ok(m.sessionContext(recs,now).length<=5);});
test('kb draft needs Igor yes; retire flags never delete',()=>{const recs=[1,2].map(i=>({signal:'down',explicit:true,tags:['x'],prompt:'p'+i}));
 assert.equal(m.kbDraft(recs)[0].enforced,false);assert.equal(m.kbDraft(recs,{igorYes:true})[0].enforced,true);
 assert.equal(m.retireFlags([{createdAt:'2020-01-01'}])[0].deleted,false);});
test('holdout + guardrails + override msg + honest refused',()=>{
 assert.equal(m.isReadOnlyCall({command:'cat .kiro/hooks/x'}),true);
 assert.equal(m.isReadOnlyCall({command:'thumbgate unblock --help'}),true);
 assert.equal(m.isReadOnlyCall({command:'grep -c . .env'}),true);
 assert.equal(m.isReadOnlyCall({command:'rm -rf /'}),false);
 assert.match(m.overrideFailMessage({lastGate:'tg-sec-persistence',lastAt:'11:42'}),/override tg-sec-persistence for 1h/);
 const s=m.honestStats([{decision:'block',gate:'g',command:'x',agent:'kiro'},{decision:'block',gate:'g',command:'x',agent:'kiro'},{decision:'warn',gate:'g'}]);
 assert.equal(s.refused,2);assert.equal(s.warned,1);assert.equal(s.repeats,1);
 assert.ok('rate' in m.holdoutReplay([{id:'a',signal:'down',tags:['x']}], [{tags:['x']}]));});
test('hook wiring: captureFromHook dedupes, uses dedicated thumbs-loop.jsonl, and produces sessionContextFromDir',()=>{const d=fs.mkdtempSync(path.join(os.tmpdir(),'tg-'));
 const existingLog=path.join(d,'.thumbgate','feedback-log.jsonl');
 fs.mkdirSync(path.dirname(existingLog),{recursive:true});
 fs.writeFileSync(existingLog,JSON.stringify({signal:'positive',timestamp:new Date().toISOString(),context:'ok'})+'\n');
 const a=m.captureFromHook({prompt:'👎',agent:'claude-code',projectDir:d,lastReply:'done?',toolCalls:[{name:'Bash',summary:'git push origin main'}],eventId:'evt-1'});
 assert.equal(a.agent,'claude-code');assert.match(a.ack,/stored a thumbs down/);
 assert.ok(a.tags.includes('reply:asked-question'));assert.ok(a.tags.includes('cmd:git-push'));
 assert.equal(m.captureFromHook({prompt:'👎',agent:'claude-code',projectDir:d,eventId:'evt-1'}).duplicate,true);
 assert.equal(m.readRecords(d).length,1);
 assert.equal(fs.readFileSync(existingLog,'utf8').trim().split('\n').length,1,'hook loop must not corrupt feedback-log.jsonl');
 assert.ok(m.sessionContextFromDir(d).length>=1&&m.sessionContextFromDir(d).length<=5);});
test('cli wiring present: hook passes transcript turn, session-start, kiro steering, cursor agent, and packaged in npm',()=>{
 const cli=fs.readFileSync(path.join(__dirname,'..','bin','cli.js'),'utf8');
 assert.match(cli,/captureFromHook/);assert.match(cli,/sessionContextFromDir/);
 assert.match(cli,/lastReply:\s*loopReply/);assert.match(cli,/toolCalls:\s*loopToolCalls/);
 assert.match(cli,/thumbgate capture --feedback=up\|down/);assert.match(cli,/thumbgate session-start/);
 assert.match(cli,/thumbs-loop\.jsonl/);assert.match(cli,/THUMBGATE_AGENT.*cursor/);
 const pkg=JSON.parse(fs.readFileSync(path.join(__dirname,'..','package.json'),'utf8'));
 assert.ok(pkg.files.includes('scripts/kiro-thumbs-loop.js'),'scripts/kiro-thumbs-loop.js must be in package.json files');});
test('redacts secrets at rest before writing thumbs-loop.jsonl even if prompt secret guard is off',()=>{
 const d=fs.mkdtempSync(path.join(os.tmpdir(),'tg-redact-'));
 const fakeKey=['sk','test','51AbCdEfGhIjKlMnOpQrStUvWxYz123456'].join('_');
 const rec=m.captureFromHook({prompt:`👎 leaked ${fakeKey}`,agent:'claude-code',projectDir:d,lastReply:`done with ${fakeKey}`});
 assert.ok(rec&&!rec.duplicate);
 const raw=fs.readFileSync(path.join(d,'.thumbgate','thumbs-loop.jsonl'),'utf8');
 assert.ok(!raw.includes(fakeKey),'raw secret must never be written to thumbs-loop.jsonl');
 assert.match(raw,/\[REDACTED:/);});
test('kiro CLI path: thumbgate capture populates thumbs-loop.jsonl and thumbgate session-start surfaces scored reminder',()=>{
 const { execFileSync }=require('node:child_process');
 const d=fs.mkdtempSync(path.join(os.tmpdir(),'tg-kiro-cli-'));
 const sub=path.join(d,'src');fs.mkdirSync(sub,{recursive:true});
 const home=fs.mkdtempSync(path.join(os.tmpdir(),'tg-kiro-home-'));
 const cliPath=path.join(__dirname,'..','bin','cli.js');
 const env={...process.env,HOME:home,THUMBGATE_NO_TELEMETRY:'1',THUMBGATE_NO_NUDGE:'1',THUMBGATE_AGENT:'kiro',THUMBGATE_PROJECT_DIR:d};
 delete env.THUMBGATE_FEEDBACK_DIR;
 // Run from subdirectory with THUMBGATE_PROJECT_DIR pointing to project root; capture down then up with --command
 execFileSync('node',[cliPath,'capture','--feedback=down','--context=done without proof','--command=git push origin main'],{cwd:sub,env,encoding:'utf8'});
 assert.equal(fs.existsSync(path.join(sub,'.thumbgate','thumbs-loop.jsonl')),false,'subdirectory must not fragment thumbs-loop store');
 let records=m.readRecords(d);
 assert.equal(records.length,1);assert.equal(records[0].agent,'kiro');assert.ok(records[0].sourceFeedbackId);
 assert.ok(records[0].tags.includes('cmd:git-push'));
 const out=execFileSync('node',[cliPath,'session-start'],{cwd:d,env,encoding:'utf8'});
 assert.match(out,/Avoid cmd:git-push/);
 // Positive CLI capture with --command must also carry cmd:git-push so it offsets the score
 execFileSync('node',[cliPath,'capture','--feedback=up','--context=verified push','--command=git push origin main'],{cwd:sub,env,encoding:'utf8'});
 records=m.readRecords(d);
 assert.equal(records.length,2);assert.ok(records[1].tags.includes('cmd:git-push'));
 // Forgetting canonical feedback ID also removes mirrored thumbs-loop.jsonl row
 const forget=require('../scripts/lesson-forget');
 const p=forget.plan({feedbackDir:path.join(d,'.thumbgate'),target:records[0].sourceFeedbackId});
 assert.ok(p.perLog.some(l=>l.name==='thumbs-loop.jsonl'&&l.remove.length===1),'forget plan must include mirrored thumbs-loop record');
 forget.apply(p);
 assert.equal(m.readRecords(d).length,1,'forget apply must remove mirrored thumbs-loop record');});
test('hook entrypoints: hook-auto-capture preserves legacy store & distinct turns, cursor-prompt prints only continue JSON',()=>{
 const { execFileSync }=require('node:child_process');
 const d=fs.mkdtempSync(path.join(os.tmpdir(),'tg-hook-cli-'));
 const legacyDir=path.join(d,'.claude','memory','feedback');fs.mkdirSync(legacyDir,{recursive:true});
 const home=fs.mkdtempSync(path.join(os.tmpdir(),'tg-hook-home-'));
 const cliPath=path.join(__dirname,'..','bin','cli.js');
 const env={...process.env,HOME:home,THUMBGATE_NO_TELEMETRY:'1',THUMBGATE_NO_NUDGE:'1'};
 delete env.THUMBGATE_FEEDBACK_DIR;delete env.THUMBGATE_AGENT;
 // Distinct turns with identical bare 👎 text must both be retained; legacy .claude/memory/feedback must stay active
 const a=m.captureFromHook({prompt:'👎',agent:'claude-code',storeDir:legacyDir,lastReply:'pushed',toolCalls:[{name:'Bash',command:'git push'}]});
 const b=m.captureFromHook({prompt:'👎',agent:'claude-code',storeDir:legacyDir,lastReply:'wiped',toolCalls:[{name:'Bash',command:'rm -rf /tmp/x'}]});
 assert.ok(!a.duplicate&&!b.duplicate,'distinct turns with same bare thumb text must not be dropped');
 // cursor-prompt must store under agent=cursor and emit ONLY {"continue":true}\n
 const cursorOut=execFileSync('node',[cliPath,'cursor-prompt'],{cwd:d,env,input:JSON.stringify({prompt:'👎 bad command'}),encoding:'utf8'});
 assert.equal(cursorOut,'{"continue":true}\n');
 assert.equal(fs.existsSync(path.join(d,'.thumbgate')),false,'legacy .claude/memory/feedback store must not be hijacked by .thumbgate creation');
 const stored=m.readRecords(d,m.LOOP_LOG_FILE,legacyDir);
 assert.ok(stored.some(r=>r.agent==='cursor'&&r.signal==='down'),'cursor-prompt must persist cursor agent record in active feedback dir');
 // Rejected canonical capture (<task-notification>) must NOT be mirrored into thumbs-loop.jsonl (explicit or implicit)
 const countBefore=m.readRecords(d,m.LOOP_LOG_FILE,legacyDir).length;
 execFileSync('node',[cliPath,'hook-auto-capture'],{cwd:d,env,input:JSON.stringify({prompt:'👎 <task-notification>noise</task-notification>'}),encoding:'utf8'});
 execFileSync('node',[cliPath,'hook-auto-capture'],{cwd:d,env,input:JSON.stringify({prompt:'are you sure? <task-notification>noise</task-notification>'}),encoding:'utf8'});
 assert.equal(m.readRecords(d,m.LOOP_LOG_FILE,legacyDir).length,countBefore,'rejected explicit or implicit transport noise must not write to thumbs-loop.jsonl');
 // Numeric prose ("-1 is the return value", "+1.0 is supported") must NOT be misclassified as feedback by hook-auto-capture
 const beforeNum=m.readRecords(d,m.LOOP_LOG_FILE,legacyDir).length;
 execFileSync('node',[cliPath,'hook-auto-capture'],{cwd:d,env,input:JSON.stringify({prompt:'-1 is the return value'}),encoding:'utf8'});
 execFileSync('node',[cliPath,'hook-auto-capture'],{cwd:d,env,input:JSON.stringify({prompt:'+1.0 is supported'}),encoding:'utf8'});
 assert.equal(m.readRecords(d,m.LOOP_LOG_FILE,legacyDir).length,beforeNum,'numeric prompts must not be captured as feedback');
 // Implicit captureFromHook must preserve explicit:false and weight:0.3 (must not qualify for kbDraft)
 const impA=m.captureFromHook({prompt:'are you sure?',agent:'claude-code',storeDir:legacyDir,lastReply:'done',toolCalls:[{name:'Bash',command:'git push'}],eventId:'imp-1'});
 const impB=m.captureFromHook({prompt:'are you sure?',agent:'claude-code',storeDir:legacyDir,lastReply:'done',toolCalls:[{name:'Bash',command:'git push'}],eventId:'imp-2'});
 assert.equal(impA.explicit,false);assert.equal(impA.weight,0.3);
 assert.equal(m.kbDraft([impA,impB]).length,0,'implicit captures must not trigger explicit-only kbDraft');
 // Already-detected natural-language signal ("looks good") must be preserved in thumbs-loop.jsonl
 execFileSync('node',[cliPath,'hook-auto-capture'],{cwd:d,env,input:JSON.stringify({prompt:'looks good, verified cleanly'}),encoding:'utf8'});
 assert.ok(m.readRecords(d,m.LOOP_LOG_FILE,legacyDir).some(r=>r.signal==='up'&&/looks good/i.test(r.prompt)),'detected natural-language signal must be stored');
 // Shared THUMBGATE_FEEDBACK_DIR must scope session-start reminders to the requesting project only
 const sharedStore=fs.mkdtempSync(path.join(os.tmpdir(),'tg-shared-loop-'));
 const projA=fs.mkdtempSync(path.join(os.tmpdir(),'tg-proj-a-'));
 const projB=fs.mkdtempSync(path.join(os.tmpdir(),'tg-proj-b-'));
 const sharedEnv={...env,THUMBGATE_FEEDBACK_DIR:sharedStore};
 execFileSync('node',[cliPath,'capture','--feedback=down','--context=bad push','--command=git push origin main'],{cwd:projA,env:sharedEnv,encoding:'utf8'});
 const outA=execFileSync('node',[cliPath,'session-start'],{cwd:projA,env:sharedEnv,encoding:'utf8'});
 const outB=execFileSync('node',[cliPath,'session-start'],{cwd:projB,env:sharedEnv,encoding:'utf8'});
 assert.match(outA,/Avoid cmd:git-push/);
 assert.doesNotMatch(outB,/Avoid cmd:git-push/,'project B must not inherit project A reminders from a shared THUMBGATE_FEEDBACK_DIR');});
