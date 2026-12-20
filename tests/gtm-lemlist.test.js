const fs=require('fs');const assert=require('assert');
const doc=fs.readFileSync('docs/gtm/LEMLIST-MAPPING.md','utf8');
assert(doc.includes('Grok Build'));assert(!/\bCursor\b/.test(doc.replace('not Cursor','')));
assert(doc.includes('$24/seat'));assert(doc.includes('$19/mo'));
assert(!doc.includes('Zero destructive'));assert(!doc.includes('$2,500'));
for(const f of ['personalized-demo-template.md','monk-mode-sprint.md','build-in-public-queue.md'])assert(fs.existsSync('docs/gtm/'+f));
console.log('gtm-lemlist 1/1 pass');
