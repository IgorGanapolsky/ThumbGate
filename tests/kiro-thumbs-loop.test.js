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
test('hook wiring: captureFromHook dedupes + sessionContextFromDir',()=>{const d=fs.mkdtempSync(path.join(os.tmpdir(),'tg-'));
 const a=m.captureFromHook({prompt:'👎',agent:'claude-code',projectDir:d,lastReply:'done?'});
 assert.equal(a.agent,'claude-code');assert.match(a.ack,/stored a thumbs down/);
 assert.equal(m.captureFromHook({prompt:'👎',agent:'claude-code',projectDir:d}).duplicate,true);
 assert.equal(m.readRecords(d).length,1);
 assert.ok(m.sessionContextFromDir(d).length<=5);});
test('cli wiring present: hook, session-start, kiro steering, cursor agent',()=>{
 const cli=fs.readFileSync(path.join(__dirname,'..','bin','cli.js'),'utf8');
 assert.match(cli,/captureFromHook/);assert.match(cli,/sessionContextFromDir/);
 assert.match(cli,/thumbgate capture --feedback=up\|down/);assert.match(cli,/THUMBGATE_AGENT.*cursor/);});
