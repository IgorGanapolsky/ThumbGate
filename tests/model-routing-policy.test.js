const assert=require('assert');const {route,TIERS}=require('../scripts/model-routing-policy');
assert.equal(route('classify').model,'claude-haiku-5-5');
assert.equal(route('irreversible').humanApproval,true);
assert.equal(route('code').rerunFailuresAt,'high');
assert.ok(Object.values(TIERS).every(t=>t.cache&&t.maxTurns<=10));
console.log('model-routing-policy: 4/4');
