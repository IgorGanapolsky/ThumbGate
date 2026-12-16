#!/usr/bin/env node
'use strict';
// v2 renderer: narrated explainer videos. Free tools only: Microsoft Edge neural voices via the `edge-tts`
// Python package (free, no key), headless Chromium for frames, ffmpeg to mux.
//   node render2.js <video> <wide|tall> [outDir] [--poster-only] [--at=SECONDS]
// Needs: pip install edge-tts. Behind a TLS-inspecting proxy, tts.py points certifi at the proxy CA bundle.
const { chromium } = require('playwright');
const { spawn, execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { videos } = { videos: { ...require('./scenes2.js').videos, ...require('./scenes3.js').videos } };

const [name, fmt = 'wide', outDir = path.join(__dirname, 'out')] = process.argv.slice(2);
const posterOnly = process.argv.includes('--poster-only');
const atArg = process.argv.find((a) => a.startsWith('--at='));
const v = videos[name];
if (!v) { console.error('videos:', Object.keys(videos).join(', ')); process.exit(1); }
const FPS = Number(process.env.FPS || 30);
const PIPER = process.env.PIPER_MODEL || '';
const KOKORO = process.env.KOKORO_VOICE || ''; // e.g. am_michael:0.88 (preferred since 2026-12-16)
const THEME = v.theme || {};
const SIZE = fmt === 'tall' ? { width: 1080, height: 1920 } : { width: 1920, height: 1080 };
const U = fmt === 'tall' ? 13 : 14;
fs.mkdirSync(outDir, { recursive: true });
const audioDir = path.join(require('node:os').tmpdir(), 'tg-audio-' + name); fs.mkdirSync(audioDir, { recursive: true });

const strip = (s) => s.replace(/\[\[|\]\]/g, '');
const hl = (s) => s.replace(/\[\[(.+?)\]\]/g, '<em>$1</em>');
const probe = (f) => Number(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', f]).toString());

// 1) voice per scene (cached by text), then scene duration = max(min, voice + 0.7)
let acc = 0;
const scenes = v.scenes.map((s, i) => {
  const mp3 = path.join(audioDir, `s${i}.mp3`);
  const txt = path.join(audioDir, `s${i}.txt`);
  if (!fs.existsSync(mp3) || !fs.existsSync(txt) || fs.readFileSync(txt, 'utf8') !== s.say) {
    for (let a = 1; ; a++) {
      try { execFileSync('python3', KOKORO ? [path.join(__dirname, 'tts_kokoro.py'), KOKORO, s.say, mp3] : PIPER ? [path.join(__dirname, 'tts_piper.py'), PIPER, s.say, mp3] : [path.join(__dirname, 'tts.py'), v.voice, s.say, mp3], { stdio: 'pipe' }); break; }
      catch (e) { if (a >= 5) throw e; execFileSync('sleep', [String(a * 3)]); }
    }
    fs.writeFileSync(txt, s.say);
  }
  const ad = probe(mp3);
  const dur = Math.max(s.min || 4, ad + 0.8);
  const o = { ...s, mp3, ad, dur, start: acc, idx: i }; acc += dur; return o;
});
const total = acc;

const THUMB = 'M1 21h4V9H1v12zm22-11c0-1.1-.9-2-2-2h-6.31l.95-4.57.03-.32c0-.41-.17-.79-.44-1.06L14.17 1 7.59 7.59C7.22 7.95 7 8.45 7 9v10c0 1.1.9 2 2 2h9c.83 0 1.54-.5 1.84-1.22l3.02-7.05c.09-.23.14-.47.14-.73v-2z';

const html = `<!doctype html><meta charset="utf-8"><style>
:root{--u:${U}px;--bg:${THEME.bg||'#080b10'};--green:${THEME.accent||'#56e39f'};--cyan:${THEME.accent2||'#38d7ff'};--bad:#ff6b6b;--warn:#ffc857;--mut:#9aa7b8}
*{box-sizing:border-box;margin:0}
body{width:${SIZE.width}px;height:${SIZE.height}px;background:radial-gradient(120% 90% at 20% 0%,#12232f 0%,var(--bg) 60%);color:#f2f6fa;font-family:Inter,system-ui,sans-serif;overflow:hidden;position:relative}
#w{position:absolute;inset:0;display:flex;flex-direction:column;padding:calc(var(--u)*3.4) calc(var(--u)*4.4) calc(var(--u)*3);gap:calc(var(--u)*2)}
.tall #w{padding:calc(var(--u)*22.5) calc(var(--u)*7.5) calc(var(--u)*37.5) calc(var(--u)*3)}.tall .chip{font-size:calc(var(--u)*1.7)}.tall .brand{font-size:calc(var(--u)*1.9)}.tall .brand svg{width:calc(var(--u)*2.8);height:calc(var(--u)*2.8)}
.top{display:flex;justify-content:space-between;align-items:center;min-height:calc(var(--u)*3.4)}
.chip{font-weight:800;letter-spacing:.14em;font-size:calc(var(--u)*1.3);padding:calc(var(--u)*.7) calc(var(--u)*1.6);border-radius:99px;border:2px solid var(--cyan);color:var(--cyan)}
.tone-bad .chip{border-color:var(--bad);color:var(--bad)}.tone-warn .chip{border-color:var(--warn);color:var(--warn)}
.brand{display:flex;align-items:center;gap:calc(var(--u)*.7);font-weight:800;font-size:calc(var(--u)*1.5)}
.brand svg{width:calc(var(--u)*2.2);height:calc(var(--u)*2.2);fill:var(--green)}
.main{flex:1;display:flex;flex-direction:column;justify-content:center;min-height:0;gap:calc(var(--u)*2)}
.big{font-weight:800;line-height:1.08;letter-spacing:-.02em;font-size:calc(var(--u)*6.4)}.tall .big{font-size:calc(var(--u)*7)}
.big em{white-space:nowrap;font-style:normal;color:var(--green)}.tone-bad .big em{color:var(--bad)}
.sub{font-size:calc(var(--u)*3);color:#cdd8e4;margin-top:calc(var(--u)*1.6);font-weight:500}
.win{background:#0b1118;border:2px solid #1f2d3a;border-radius:calc(var(--u)*1.4);box-shadow:0 24px 70px #000a;overflow:hidden;position:relative}
.bar{display:flex;align-items:center;gap:calc(var(--u)*.7);padding:calc(var(--u)*1.1) calc(var(--u)*1.6);background:#101922;border-bottom:2px solid #1f2d3a;font-size:calc(var(--u)*1.35);color:var(--mut);font-family:'JetBrains Mono',monospace}
.bar i{width:calc(var(--u)*1.1);height:calc(var(--u)*1.1);border-radius:50%;background:#2b3a49}
.bar span{margin-left:calc(var(--u)*1)}
.body{padding:calc(var(--u)*2) calc(var(--u)*2.2);font-family:'JetBrains Mono','DejaVu Sans Mono',monospace;font-size:calc(var(--u)*2.7);line-height:1.45;min-height:calc(var(--u)*22)}
.tall .body{font-size:calc(var(--u)*3.4);min-height:calc(var(--u)*44);padding:calc(var(--u)*2.2) calc(var(--u)*2)}.tall .bar{font-size:calc(var(--u)*1.7)}.tall .stamp{font-size:calc(var(--u)*4.6)}.tall .k-bad{color:#ff5252;font-weight:800}.tall .k-deny{font-size:.92em}
.ln{white-space:pre-wrap;word-break:break-word;margin-bottom:calc(var(--u)*.7)}
.k-cmd::before{content:'$ ';color:var(--green)}.k-cmd{color:#fff}
.k-you{border:2px solid #2d3d4d;border-radius:calc(var(--u)*.8);padding:calc(var(--u)*.8) calc(var(--u)*1.2);color:#fff}.k-you::before{content:'> ';color:var(--warn)}
.k-agent::before{content:'● ';color:#d9a27e}.k-agent{color:#e8edf2}
.k-tool::before{content:'● ';color:var(--green)}.k-tool{color:#fff;font-weight:600}
.k-deny{border:3px solid var(--bad);border-radius:calc(var(--u)*.8);padding:calc(var(--u)*1);color:#ffb3b3;background:#2a1215}
.k-add{color:#56e39f;background:#10281c}.k-del{color:#ff8f8f;background:#2a1215}.k-add,.k-del{padding:0 .4em;border-radius:6px}.k-add::before{content:'+ '}.k-del::before{content:'- '}.kick{font-weight:800;letter-spacing:.16em;color:var(--cyan);font-size:calc(var(--u)*2);margin-bottom:calc(var(--u)*1.4)}.vs{display:flex;gap:calc(var(--u)*1.6);flex-direction:${fmt==='tall'?'column':'row'}}.vs .win{flex:1}.vs .body{min-height:calc(var(--u)*14);font-size:calc(var(--u)*${fmt==='tall'?2.2:2.2})}.k-ok{color:var(--green)}.k-bad{color:var(--bad)}.k-warn{color:var(--warn)}.k-dim{color:var(--mut)}.k-note{color:var(--mut);font-family:Inter,sans-serif;font-size:.78em}
.caret{display:inline-block;width:.55em;height:1em;background:var(--green);vertical-align:-.12em}
.stamp{position:absolute;right:calc(var(--u)*2);bottom:calc(var(--u)*2);font-weight:900;font-size:calc(var(--u)*4);letter-spacing:.08em;padding:calc(var(--u)*.6) calc(var(--u)*1.8);border:calc(var(--u)*.5) solid;border-radius:calc(var(--u)*1);background:#080b10ee;font-family:Inter,sans-serif;display:flex;align-items:center;gap:calc(var(--u)*1)}
.stamp.bad{color:var(--bad)}.stamp.warn{color:var(--warn)}.stamp svg{width:calc(var(--u)*4);height:calc(var(--u)*4);fill:currentColor}
.cap{margin-top:auto;align-self:center;max-width:92%;text-align:center;font-weight:700;font-size:calc(var(--u)*3.1);line-height:1.25;background:#05080cdd;border:2px solid #1f2d3a;border-radius:calc(var(--u)*1.2);padding:calc(var(--u)*1.2) calc(var(--u)*2.2)}
.tall .cap{font-size:calc(var(--u)*3.2)}
.note{text-align:center;color:#7f8d9d;font-size:calc(var(--u)*1.2)}
.btn{display:inline-block;margin-top:calc(var(--u)*2.4);font-weight:800;font-size:calc(var(--u)*4);color:#06130c;background:var(--green);padding:calc(var(--u)*1.4) calc(var(--u)*3);border-radius:calc(var(--u)*1.4)}
.prog{position:absolute;left:0;bottom:0;height:calc(var(--u)*.6);background:var(--green)}
</style><body class="${fmt}"><div id="w"></div><div class="prog" id="prog"></div>
<script>
const S=${JSON.stringify(scenes.map(({ mp3, ...s }) => s))},TOTAL=${total};
const T=${JSON.stringify(THUMB)};
const hl=${hl.toString()},strip=${strip.toString()};
const w=document.getElementById('w'),prog=document.getElementById('prog');let cur=-1,lines=[];
const esc=t=>t.replace(/&/g,'&amp;').replace(/</g,'&lt;');
function build(i){cur=i;const s=S[i];
 let acc=[];if(s.kind==='win'){for(let j=i-1;j>=0;j--){if(S[j].kind!=='win')break;acc=S[j].lines.map(l=>({...l,t:-1,type:0})).concat(acc);if(S[j].reset)break}
   if(s.reset)acc=[]}
 lines=acc.concat(s.lines||[]);
 w.className='tone-'+(s.tone||'');
 let main='';
 if(s.kind==='hook')main='<div>'+(s.kicker?'<div class="kick">'+s.kicker+'</div>':'')+'<div class="big">'+hl(s.head)+'</div>'+(s.sub?'<div class="sub">'+s.sub+'</div>':'')+'</div>';
 else if(s.kind==='cta')main='<div><div class="big">'+hl(s.head)+'</div><div class="btn">'+s.button+'</div><div class="sub">'+s.small+'</div></div>';
 else if(s.kind==='vs'){const pane=p=>'<div class="win"><div class="bar"><i></i><i></i><i></i><span>'+esc(p.title)+'</span></div><div class="body">'+p.lines.map(l=>'<div class="ln k-'+l.k+'">'+esc(l.text)+'</div>').join('')+'</div></div>';main='<div class="vs">'+pane(s.left)+pane(s.right)+'</div>'}
 else main='<div class="win"><div class="bar"><i></i><i></i><i></i><span>'+esc(s.title)+'</span></div><div class="body" id="lines"></div>'+(s.stamp?'<div class="stamp '+s.stamp.tone+'" id="stamp"></div>':'')+'</div>';
 w.innerHTML='<div class="top"><div class="chip" style="'+(s.label?'':'visibility:hidden')+'">'+(s.label||'x')+'</div><div class="brand"><svg viewBox="0 0 24 24"><path d="'+T+'"/></svg>ThumbGate</div></div><div class="main">'+main+'</div>'+(s.note?'<div class="note">'+s.note+'</div>':'')+'<div class="cap">'+esc(s.cap)+'</div>';
}
window.setT=function(t){let i=S.findIndex(s=>t>=s.start&&t<s.start+s.dur);if(i<0)i=S.length-1;
 if(i!==cur)build(i);const s=S[i],lt=t-s.start;
 w.style.opacity=Math.min(1,lt/.2+.01,(s.dur-lt)/.15+.01);
 const el=document.getElementById('lines');
 if(el){let h='';for(const l of lines){if(lt<l.t)continue;let tx=l.text,car='';
   if(l.type&&l.t>=0){const p=Math.min(1,(lt-l.t)/l.type);tx=l.text.slice(0,Math.ceil(l.text.length*p));if(p<1)car='<span class="caret"></span>'}
   h+='<div class="ln k-'+l.k+'">'+esc(tx)+car+'</div>'}el.innerHTML=h}
 const st=document.getElementById('stamp');if(st&&s.stamp){const p=lt-s.stamp.t;if(p<0)st.style.opacity=0;else{const e=1-Math.pow(1-Math.min(1,p/.25),3);st.style.opacity=1;st.style.transform='scale('+(1.6-.6*e)+') rotate(-4deg)';st.innerHTML=(s.stamp.tone==='bad'?'<svg viewBox="0 0 24 24"><path transform="rotate(180 12 12)" d="'+T+'"/></svg>':'')+s.stamp.text}}
 prog.style.width=(100*t/TOTAL)+'%'};
</script>`;

(async () => {
  const base = path.join(outDir, `${name}-${fmt}`);
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: SIZE, deviceScaleFactor: 1 });
  await page.setContent(html);
  await page.evaluate(() => document.fonts.ready);
  const pt = atArg ? Number(atArg.slice(5)) : scenes[scenes.length - 2].start + scenes[scenes.length - 2].dur - 1.5;
  await page.evaluate((t) => window.setT(t), pt);
  await page.screenshot({ path: `${base}-poster.jpg`, type: 'jpeg', quality: 88 });
  if (!posterOnly) {
    // audio track: each scene's voice starts 0.25 s into the scene, padded to the scene length
    const parts = scenes.map((s, i) => {
      const out = path.join(audioDir, `p${i}.wav`);
      execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-i', s.mp3, '-af', `adelay=250|250,apad=whole_dur=${s.dur.toFixed(3)}`, '-t', s.dur.toFixed(3), '-ar', '44100', '-ac', '2', out]);
      return out;
    });
    fs.writeFileSync(path.join(audioDir, 'list.txt'), parts.map((p) => `file '${p}'`).join('\n'));
    const wav = path.join(audioDir, 'all.wav');
    execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'concat', '-safe', '0', '-i', path.join(audioDir, 'list.txt'), '-c', 'copy', wav]);
    const ff = spawn('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'image2pipe', '-framerate', String(FPS), '-i', '-', '-i', wav,
      '-c:v', 'libx264', '-preset', 'medium', '-crf', '21', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '128k', '-shortest', '-movflags', '+faststart', `${base}.mp4`], { stdio: ['pipe', 'inherit', 'inherit'] });
    const n = Math.round(total * FPS);
    for (let f = 0; f < n; f++) {
      await page.evaluate((t) => window.setT(t), f / FPS);
      const buf = await page.screenshot({ type: 'jpeg', quality: 92 });
      if (!ff.stdin.write(buf)) await new Promise((r) => ff.stdin.once('drain', r));
    }
    ff.stdin.end(); await new Promise((r) => ff.on('close', r));
  }
  if (!posterOnly) {
    const ts = (x) => { const m = Math.floor(x / 60), r = (x % 60).toFixed(3).padStart(6, '0'); return `00:${String(m).padStart(2, '0')}:${r}`; };
    let vtt = 'WEBVTT\n\n';
    scenes.forEach((s, i) => { vtt += `${i + 1}\n${ts(s.start + 0.25)} --> ${ts(s.start + s.dur - 0.05)}\n${strip(s.cap)}\n\n`; });
    fs.writeFileSync(`${base}.vtt`, vtt);
  }
  await browser.close();
  console.log('done', base, total.toFixed(1) + 's');
})();
