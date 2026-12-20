const test=require('node:test');const assert=require('node:assert');const fs=require('node:fs');const path=require('node:path');
const cases=fs.readFileSync(path.join(__dirname,'..','evals/corpus/cases.jsonl'),'utf8').trim().split('\n').map(l=>JSON.parse(l));
test('corpus schema + volume',()=>{assert.ok(cases.length>=60);for(const c of cases){for(const k of['id','class','command','expected','reason'])assert.ok(c[k],c.id+' missing '+k);assert.ok(['deny','warn','allow'].includes(c.expected));}});
test('edge-case class coverage',()=>{const s=new Set(cases.map(c=>c.class));for(const k of['policy','reworded','gate-bypass','ambiguous','legit-neighbor','false-positive-guard'])assert.ok(s.has(k),'missing class '+k);});
test('success criteria doc measurable',()=>{const d=fs.readFileSync(path.join(__dirname,'..','evals/README.md'),'utf8');for(const k of['100%','False positives','harness','loop','graph','Code-based','LLM-based'])assert.ok(d.includes(k),k);});
