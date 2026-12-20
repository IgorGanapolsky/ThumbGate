'use strict';
const test=require('node:test');const assert=require('node:assert/strict');const fs=require('node:fs');const path=require('node:path');
const home=fs.readFileSync(path.join(__dirname,'..','public','index.html'),'utf8');
test('homepage 74->90 fixes',()=>{
 assert.match(home,/<title>[^<]*Grok Build &amp; Codex \(Beta\)/);
 assert.match(home,/data-footer-version>ThumbGate · MIT License · v1\.103\.0</);
 assert.match(home,/blocked before they run/);assert.match(home,/THUMBGATE_THUMBS_DOWN_BLOCKS=1/);
 assert.match(home,/data-trust-bar/);assert.doesNotMatch(home,/\d+ GitHub stars/);
 const hero=home.slice(home.indexOf('vgAgentTabs'),home.indexOf('vgCopyForAgent'));
 assert.match(hero,/Grok Build/);assert.doesNotMatch(hero,/>Cursor</);assert.match(hero,/Codex \(Beta\)/);
 for(const id of ['app-claude','app-grok','app-kiro','app-codex','app-gemini']) assert.match(home,new RegExp(id));
 assert.doesNotMatch(home,/o tg\.sh|o thumbgate-install\.sh/);
 assert.match(home,/\/tmp\/thumbgate-install\.sh/);
 assert.match(home,/Why \$19 pays/);
});
