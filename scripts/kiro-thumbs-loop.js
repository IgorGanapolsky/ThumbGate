'use strict';
/** Kiro ranked 1-5 (2026-12-20): typed thumbs capture, behavior tags,
 * per-tag decay scores, 5-line session context, kb draft promotion (Igor yes
 * only), holdout replay, false-positive guardrails, honest refused counts. */
const fs=require('node:fs');const path=require('node:path');const crypto=require('node:crypto');
const { redactSecrets } = require('./secret-redaction');
const UP=/^\s*(?:👍|:\+1:|\+1|thumbs?\s*up)/i, DOWN=/^\s*(?:👎|:-1:|-1|thumbs?\s*down)/i;
const IMPLICIT_NEG=[/are you sure/i,/you are lying/i,/unacceptable/i,/fix this/i];
function classifyPrompt(text=''){const t=String(text);
 if(UP.test(t))return{signal:'up',explicit:true,weight:1};
 if(DOWN.test(t))return{signal:'down',explicit:true,weight:1};
 if(IMPLICIT_NEG.some(r=>r.test(t)))return{signal:'down',explicit:false,weight:0.3};
 if(/^\s*(do it|always yes)\b/i.test(t))return{signal:'up',explicit:false,weight:0.3};
 return null;}
function behaviorTags({toolCalls=[],reply=''}={}){const tags=new Set();
 for(const c of toolCalls){const n=typeof c==='string'?c:(c.name||'');if(n)tags.add('tool:'+n.toLowerCase());
  const cmd=String(c.command||c.summary||c.input?.command||'');if(/\bgit push\b/.test(cmd))tags.add('cmd:git-push');
  if(/\brm\s+-rf\b/.test(cmd))tags.add('cmd:rm-rf');}
 if(/\?\s*$/.test(String(reply).trim()))tags.add('reply:asked-question');
 if(/\b(done|shipped|fixed)\b/i.test(reply)&&!/(https?:|#\d+|verified|test)/i.test(reply))tags.add('reply:claimed-done-no-proof');
 return[...tags];}
function captureSignal({prompt,agent='kiro',projectDir=process.cwd(),storeDir=null,lastReply='',toolCalls=[],now=new Date(),logFile='feedback-log.jsonl',sourceFeedbackId=null,eventId=null,signal=null,projectKey=null}={}){
 const c=(signal==='up'||signal==='down')?{signal,explicit:true,weight:1}:classifyPrompt(prompt);if(!c)return null;
 const safePrompt=redactSecrets(String(prompt??'')).slice(0,200);
 const safeContext=redactSecrets(String(lastReply??'')).slice(0,500);
 const rec={id:crypto.randomUUID(),ts:now.toISOString(),agent:String(agent||'kiro'),...c,tags:behaviorTags({toolCalls,reply:lastReply}),
  context:safeContext,prompt:safePrompt,...(sourceFeedbackId?{sourceFeedbackId:String(sourceFeedbackId)}:{}),...(eventId?{eventId:String(eventId)}:{}),...(projectKey?{projectKey:String(projectKey)}:{})};
 const dir=storeDir||path.join(projectDir,'.thumbgate');fs.mkdirSync(dir,{recursive:true});
 fs.appendFileSync(path.join(dir,logFile),JSON.stringify(rec)+'\n');
 return{...rec,ack:`ThumbGate stored a thumbs ${c.signal} for ${rec.tags.join(', ')||'last reply'}`};}
/** Per-tag decayed score: 7-day half-life, up +, down -. */
function tagScores(records=[],now=new Date()){const s={};
 for(const r of records){const age=(now-new Date(r.ts))/864e5;const d=Math.pow(0.5,Math.max(0,age)/7);
  for(const t of r.tags||[]){s[t]=(s[t]||0)+(r.signal==='up'?1:-1)*(r.weight??1)*d;}}
 return Object.entries(s).map(([tag,score])=>({tag,score:+score.toFixed(3)})).sort((a,b)=>a.score-b.score);}
function sessionContext(records=[],now=new Date()){const worst=tagScores(records,now).filter(x=>x.score<0).slice(0,5);
 return worst.map(x=>`Avoid ${x.tag} (score ${x.score})`).slice(0,5);}
/** 2+ matching downs -> kb DRAFT only; enforced only after Igor yes. */
function kbDraft(records=[],{igorYes=false}={}){const byTag={};
 for(const r of records)if(r.signal==='down'&&r.explicit)for(const t of r.tags||[])(byTag[t]??=[]).push(r);
 return Object.entries(byTag).filter(([,v])=>v.length>=2).map(([tag,v])=>({tag,status:igorYes?'approved':'draft',
  enforced:!!igorYes,evidence:v.map(x=>x.prompt),rule:`Do not repeat ${tag} without proof/approval.`}));}
function retireFlags(lessons=[],now=new Date()){return lessons.filter(l=>
 (now-new Date(l.lastMatchedAt||l.createdAt))/864e5>30||(l.downsAfter||0)>=2)
 .map(l=>({...l,flag:'retire-review',deleted:false}));}
/** Holdout: deterministic 20% by id hash, replay vs lessons. */
function holdoutReplay(records=[],lessons=[]){const hold=records.filter(r=>
 parseInt(crypto.createHash('sha256').update(r.id||r.ts).digest('hex').slice(0,2),16)%5===0);
 const neg=hold.filter(r=>r.signal==='down');
 const caught=neg.filter(r=>(r.tags||[]).some(t=>lessons.some(l=>(l.tags||[]).includes(t))));
 return{holdout:hold.length,negatives:neg.length,caught:caught.length,
  rate:neg.length?caught.length/neg.length:null,pass:neg.length?caught.length/neg.length>0.5:null};}
/** Ranked 2 guardrails: reads/--help/counts never blocked. */
function isReadOnlyCall({tool='',command=''}={}){const c=String(command).trim();
 if(/^(read_file|cat|head|tail|ls|grep -c|wc)\b/i.test(tool)||/^(cat|head|tail|ls)\s/.test(c))return true;
 if(/\bthumbgate\s+unblock\s+(--help|-h|list)\b/.test(c))return true;
 if(/^(grep\s+-c|wc\s+-l)\b/.test(c))return true;return false;}
function overrideFailMessage({lastGate,lastAt,windowMin=15}={}){return lastGate?
 `No block in the last ${windowMin} min. The last one was ${lastGate} at ${lastAt}. Say \`override ${lastGate} for 1h\`.`:
 `No block in the last ${windowMin} min.`;}
/** Ranked 3: refused != warned, per agent/project, repeat rate. */
function honestStats(events=[]){const by={};let refused=0,warned=0,repeats=0;const seen=new Set();
 for(const e of events){const k=`${e.agent||'unknown'}:${e.project||'default'}`;by[k]??={refused:0,warned:0,signals:0};
  if(e.decision==='block'||e.decision==='refused'){refused++;by[k].refused++;}
  if(e.decision==='warn'){warned++;by[k].warned++;}
  if(e.signal)by[k].signals++;
  const sig=e.gate+':'+(e.command||'');if(e.decision==='block'){if(seen.has(sig))repeats++;seen.add(sig);}}
 return{refused,warned,repeats,repeatRate:refused?repeats/refused:0,by};}
/** Hook wiring (2026-12-20): use dedicated thumbs-loop.jsonl so feedback-log.jsonl schema stays pure, and dedupe duplicate hook delivery. */
const LOOP_LOG_FILE='thumbs-loop.jsonl';
function readRecords(projectDir=process.cwd(),logFile=LOOP_LOG_FILE,storeDir=null){try{return fs.readFileSync(path.join(storeDir||path.join(projectDir,'.thumbgate'),logFile),'utf8').split('\n').filter(Boolean).map(l=>{try{return JSON.parse(l)}catch{return null}}).filter(Boolean);}catch{return[];}}
function captureFromHook({prompt,agent='claude-code',projectDir=process.cwd(),storeDir=null,lastReply='',toolCalls=[],now=new Date(),sourceFeedbackId=null,eventId=null,signal=null,projectKey=null}={}){
 const c=(signal==='up'||signal==='down')?{signal,explicit:true,weight:1}:classifyPrompt(prompt);if(!c)return null;
 const agentStr=String(agent||'claude-code');
 const safePrompt=redactSecrets(String(prompt??'')).slice(0,200);
 const safeContext=redactSecrets(String(lastReply??'')).slice(0,500);
 const tagsKey=JSON.stringify(behaviorTags({toolCalls,reply:lastReply}));
 const records=readRecords(projectDir,LOOP_LOG_FILE,storeDir);
 const dup=eventId
  ? records.some(r=>r.eventId===String(eventId))
  : records.some(r=>r.agent===agentStr&&r.prompt===safePrompt&&r.context===safeContext&&JSON.stringify(r.tags||[])===tagsKey&&(!projectKey||!r.projectKey||r.projectKey===String(projectKey))&&Math.abs(now-new Date(r.ts))<120000);
 if(dup)return{duplicate:true,ack:`ThumbGate already stored that thumbs ${c.signal}.`};
 return captureSignal({prompt,agent:agentStr,projectDir,storeDir,lastReply,toolCalls,now,logFile:LOOP_LOG_FILE,sourceFeedbackId,eventId,signal:c.signal,projectKey});}
function sessionContextFromDir(projectDir=process.cwd(),now=new Date(),storeDir=null,projectKey=null){
 const records=readRecords(projectDir,LOOP_LOG_FILE,storeDir);
 const scoped=projectKey?records.filter(r=>r.projectKey?r.projectKey===String(projectKey):!storeDir):records;
 return sessionContext(scoped,now);}
module.exports={LOOP_LOG_FILE,classifyPrompt,behaviorTags,captureSignal,captureFromHook,readRecords,sessionContextFromDir,tagScores,sessionContext,kbDraft,retireFlags,holdoutReplay,isReadOnlyCall,overrideFailMessage,honestStats};
