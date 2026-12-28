const test=require('node:test');const assert=require('node:assert');const fs=require('fs');const path=require('path');
const read=p=>fs.readFileSync(path.join(__dirname,'..',p),'utf8');
test('hook inspector clears stale findings on null',()=>{const h=read('public/tools/hook-inspector.html');assert.match(h,/INVALID CONFIG/);assert.doesNotMatch(h,/if \(!obj \|\| typeof obj !== 'object'\) return;/);});
test('billing error asks for same identifier as form',()=>{const b=read('scripts/billing.js');assert.match(b,/license key or checkout session ID was not recognized/);assert.doesNotMatch(b,/Stripe customer ID \(cus_/);const s=read('src/api/server.js');assert.match(s,/effectiveSessionId/);});
test('diagram phone readability',()=>{const h=read('public/index.html');assert.match(read('public/how-it-works.html'),/Tap diagram to open full size/);assert.match(h,/max-width:640px/);});
