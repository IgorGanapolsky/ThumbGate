const assert=require('assert');const {buildBrief,selfReviewPrompts,reasoningMode}=require('../scripts/prompt-brief');
let n=0;const t=(name,fn)=>{fn();n++;console.log('ok',name)};
t('brief anchors critical top+bottom',()=>{const b=buildBrief({role:'a gate reviewer',task:'review PR',constraints:['never approve unverified'],negative:['invent facts'],format:'[VERDICT]'});assert(b.startsWith('CRITICAL: never approve'));assert(b.trim().endsWith('CRITICAL: never approve unverified'));assert(b.includes('Do not:'));});
t('question rejected',()=>assert.throws(()=>buildBrief({task:'hi'})));
t('self-review 3 steps',()=>assert.strictEqual(selfReviewPrompts().length,3));
t('reasoning routing',()=>{assert.strictEqual(reasoningMode({stakes:'high'}),'extended');assert.strictEqual(reasoningMode({}),'standard')});
console.log(n+'/4 pass');
