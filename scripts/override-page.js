'use strict';

// The HTML of the person-only override page (/override). Data is loaded by the page from /override/state.

function renderOverridePage({ session }) {
  const locked = !session;
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="referrer" content="no-referrer"><title>ThumbGate admin override</title>
<style>
body{font:15px/1.45 system-ui,sans-serif;max-width:900px;margin:24px auto;padding:0 16px;color:#111;background:#fafafa}
h1{font-size:22px;margin:0 0 4px}h2{font-size:17px;margin:24px 0 8px}
.muted{color:#555}.card{background:#fff;border:1px solid #ddd;border-radius:8px;padding:12px;margin:8px 0}
code{background:#f0f0f0;padding:1px 4px;border-radius:4px;word-break:break-all}
button{padding:4px 10px;margin-left:6px;cursor:pointer}input[type=text]{padding:4px 6px}
#confirmBox{position:sticky;top:0;background:#fff8d6;border:1px solid #e0c860;border-radius:8px;padding:10px;margin:12px 0}
#result{min-height:20px;margin:8px 0}
</style></head><body>
<h1>ThumbGate admin override</h1>
<p class="muted">Only you, the person, can lift a gate here. An agent can open this page, but it cannot approve.</p>
${locked ? `<div class="card"><strong>This page is locked.</strong> Open it from <code>thumbgate dashboard --open</code>, which hands a one-time link straight to your browser. If this tab was opened from an old link, run <code>thumbgate dashboard --open</code> again.</div>` : `
<div id="confirmBox">To approve an action, type <strong>APPROVE</strong> here, then click the action:
<input id="confirm" type="text" autocomplete="off" placeholder="APPROVE" aria-label="Type APPROVE to confirm"></div>
<div id="result" role="status" aria-live="polite"></div>
<h2>Current holds</h2><div id="holds" class="card">Loading...</div>
<h2>Recent blocks</h2><div id="blocks" class="card">Loading...</div>
<h2>Rules that fired</h2><div id="rules" class="card">Loading...</div>
<h2>Learned rules</h2><div id="learned" class="card">Loading...</div>
<h2>Active allow-once grants and disabled rules</h2><div id="active" class="card">Loading...</div>
<script>
(function(){
  var project = new URLSearchParams(location.search).get('project') || '';
  var q = project ? '?project=' + encodeURIComponent(project) : '';
  function esc(s){return String(s==null?'':s).replace(/[&<>"']/g,function(c){return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c];});}
  function btn(label, action, attrs){return '<button data-action="'+action+'" '+attrs+'>'+label+'</button>';}
  function load(){
    fetch('/override/state'+q,{credentials:'same-origin'}).then(function(r){return r.json().then(function(b){return {ok:r.ok,b:b};});}).then(function(x){
      if(!x.ok){document.getElementById('result').textContent=x.b.error||'Could not load.';return;}
      var s=x.b;
      document.getElementById('holds').innerHTML = s.holdsOff ? 'Holds are off for this project.' : (s.holds.length ? s.holds.length+' thumbs-down hold(s) active. '+btn('Release holds','release-holds','') : 'No holds.');
      document.getElementById('blocks').innerHTML = s.recentBlocks.length ? s.recentBlocks.map(function(b){
        return '<div style="margin:6px 0"><code>'+esc(b.shown)+'</code><br><span class="muted">'+esc(b.gate)+' at '+esc(new Date(b.at).toLocaleString())+'</span> '
          +(b.overridable ? btn('Allow once (10 min)','allow-once','data-id="'+esc(b.id)+'"') : '<span class="muted">hard block: change the command instead</span>')+'</div>';
      }).join('') : 'No recent blocks recorded.';
      document.getElementById('rules').innerHTML = s.rules.length ? s.rules.map(function(g){
        return '<div style="margin:6px 0"><code>'+esc(g.gate)+'</code> refused '+Number(g.blocked)+' call(s) '
          +(g.disabled ? '<span class="muted">disabled until '+esc(new Date(g.disabledUntil).toLocaleString())+'</span> '+btn('Enable now','enable-rule','data-gate="'+esc(g.gate)+'"')
            : g.hard ? '<span class="muted">hard block</span>' : btn('Disable for 1 hour','disable-rule','data-gate="'+esc(g.gate)+'"'))+'</div>';
      }).join('') : 'No rules have refused calls yet.';
      document.getElementById('learned').innerHTML = s.learned.length ? s.learned.map(function(g){
        return '<div style="margin:6px 0"><code>'+esc(g.id)+'</code> <span class="muted">'+esc(g.action)+' '+esc(g.pattern)+'</span> '
          +(g.disabled ? btn('Enable','enable-learned','data-id="'+esc(g.id)+'"') : btn('Disable','disable-learned','data-id="'+esc(g.id)+'"'))
          +btn('Remove','remove-learned','data-id="'+esc(g.id)+'"')+'</div>';
      }).join('') : 'No learned rules in this project.';
      var a=[];
      s.allowOnce.forEach(function(g){a.push('<div>Allow once: <code>'+esc(g.shown)+'</code> until '+esc(new Date(g.expiresAt).toLocaleString())+'</div>');});
      document.getElementById('active').innerHTML = a.length ? a.join('') : 'None.';
    });
  }
  document.addEventListener('click',function(ev){
    var b=ev.target.closest('button[data-action]'); if(!b) return;
    var confirm=document.getElementById('confirm').value.trim();
    var out=document.getElementById('result');
    if(confirm!=='APPROVE'){out.textContent='Type APPROVE in the box first.';return;}
    fetch('/override/action'+q,{method:'POST',credentials:'same-origin',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({action:b.dataset.action,id:b.dataset.id,gate:b.dataset.gate,confirm:confirm})})
      .then(function(r){return r.json().then(function(j){out.textContent=j.message||j.error||(r.ok?'Done.':'Failed.');});})
      .then(function(){document.getElementById('confirm').value='';load();});
  });
  load();
})();
</script>`}
</body></html>`;
}

module.exports = { renderOverridePage };
