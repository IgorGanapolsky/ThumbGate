const fs=require('fs'),path=require('path'),assert=require('assert');
const read=p=>fs.readFileSync(path.join(__dirname,'..',p),'utf8');
const pricing=read('docs/sales/TEAM-PRICING-POSITIONING.md');
const gtm=read('docs/sales/GTM-TEAM-SEGMENT.md');
const outreach=read('docs/sales/outreach-team-segment.md');
for(const d of [pricing,gtm,outreach]) assert.match(d,/Version: v1\.0\.0/);
assert.match(pricing,/5–100/); assert.match(pricing,/\$19\/mo/);
assert.match(pricing,/\$149\/yr/); assert.match(pricing,/\$24\/seat\/mo/);
assert.match(pricing,/\$120\/mo/); assert.match(pricing,/\$2,400\/mo/);
assert.match(gtm,/Recurring/); assert.match(gtm,/Burn discipline/);
assert.match(outreach,/5–100 seat/);
for(const d of [pricing,gtm,outreach]){assert.doesNotMatch(d,/\$2,500/);assert.doesNotMatch(d,/guaranteed|best in the world/i);}
console.log('lemlist-team-positioning: pass');
