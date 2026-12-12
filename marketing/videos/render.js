#!/usr/bin/env node
'use strict';
// Renders a storyboard from scenes.js to MP4 (+ WebVTT captions, poster, GIF) with free tools only:
// headless Chromium (Playwright) draws each frame, ffmpeg encodes. No fake mockups: terminal text
// is copied from real runs, see scenes.js.
//   node render.js <video> <wide|tall> [outDir] [--poster-only]
const { chromium } = require('playwright');
const { spawn, execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { videos } = require('./scenes.js');

const [name, fmt = 'wide', outDir = path.join(__dirname, 'out')] = process.argv.slice(2);
const posterOnly = process.argv.includes('--poster-only');
const v = videos[name];
if (!v) { console.error('videos:', Object.keys(videos).join(', ')); process.exit(1); }
const FPS = 30;
const SIZE = fmt === 'tall' ? { width: 1080, height: 1920 } : { width: 1920, height: 1080 };
const U = fmt === 'tall' ? 13.2 : 14;   // layout unit in px

const hl = (s) => s.replace(/\[\[(.+?)\]\]/g, '<em>$1</em>');
const strip = (s) => s.replace(/\[\[|\]\]/g, '');
let acc = 0;
const scenes = v.scenes.map((s) => { const o = { ...s, start: acc }; acc += s.dur; return o; });
const total = acc;

const THUMB = (down) => `<svg viewBox="0 0 24 24" class="thumb ${down ? 'down' : 'up'}"><path d="M1 21h4V9H1v12zm22-11c0-1.1-.9-2-2-2h-6.31l.95-4.57.03-.32c0-.41-.17-.79-.44-1.06L14.17 1 7.59 7.59C7.22 7.95 7 8.45 7 9v10c0 1.1.9 2 2 2h9c.83 0 1.54-.5 1.84-1.22l3.02-7.05c.09-.23.14-.47.14-.73v-2z" ${down ? 'transform="rotate(180 12 12)"' : ''}/></svg>`;

const html = `<!doctype html><meta charset="utf-8"><style>
:root{--u:${U}px;--bg:#080b10;--green:#56e39f;--cyan:#38d7ff;--bad:#ff6b6b;--warn:#ffc857;--mut:#9aa7b8}
*{box-sizing:border-box;margin:0}
body{width:${SIZE.width}px;height:${SIZE.height}px;background:radial-gradient(120% 90% at 20% 0%,#10202b 0%,var(--bg) 60%);color:#f2f6fa;font-family:Inter,system-ui,sans-serif;overflow:hidden;position:relative}
.wrap{position:absolute;inset:0;display:flex;flex-direction:column;padding:calc(var(--u)*4.2) calc(var(--u)*5);gap:calc(var(--u)*2.2)}
.tall .wrap{padding:calc(var(--u)*9) calc(var(--u)*5) calc(var(--u)*11)}
.top{display:flex;justify-content:space-between;align-items:center}
.chip{font-weight:800;letter-spacing:.14em;font-size:calc(var(--u)*1.35);padding:calc(var(--u)*.7) calc(var(--u)*1.6);border-radius:99px;border:2px solid var(--cyan);color:var(--cyan)}
.tone-bad .chip{border-color:var(--bad);color:var(--bad)}.tone-ok .chip{border-color:var(--green);color:var(--green)}.tone-warn .chip{border-color:var(--warn);color:var(--warn)}
.tag{font-size:calc(var(--u)*1.3);color:var(--mut);font-weight:600}
.brand{display:flex;align-items:center;gap:calc(var(--u)*.8);font-weight:800;font-size:calc(var(--u)*1.7)}
.brand svg{width:calc(var(--u)*2.4);height:calc(var(--u)*2.4);fill:var(--green)}
.main{flex:1;display:flex;flex-direction:column;justify-content:center;gap:calc(var(--u)*2.6);min-height:0}
.wide .main{flex-direction:row;align-items:center;gap:calc(var(--u)*4)}
.wide .main>*{flex:1 1 0;min-width:0}
.head{font-weight:800;line-height:1.1;letter-spacing:-.02em;font-size:calc(var(--u)*5.6)}
.tall .head{font-size:calc(var(--u)*6.4)}
.head.has-term{font-size:calc(var(--u)*4.6)}.tall .head.has-term{font-size:calc(var(--u)*5.4)}
.head em{font-style:normal;color:var(--green)}.tone-bad .head em{color:var(--bad)}.tone-warn .head em{color:var(--warn)}
.sub{margin-top:calc(var(--u)*1.6);font-size:calc(var(--u)*2.5);color:#cdd8e4;font-weight:500;line-height:1.3}
.term{background:#0b1118;border:2px solid #1f2d3a;border-radius:calc(var(--u)*1.4);padding:calc(var(--u)*1.8) calc(var(--u)*2);font-family:'JetBrains Mono','DejaVu Sans Mono',monospace;font-size:calc(var(--u)*2.0);line-height:1.5;min-height:calc(var(--u)*22);position:relative;box-shadow:0 20px 60px #0008}
.tall .term{font-size:calc(var(--u)*2.15)}
.dots{display:flex;gap:calc(var(--u)*.7);margin-bottom:calc(var(--u)*1.2)}.dots i{width:calc(var(--u)*1.2);height:calc(var(--u)*1.2);border-radius:50%;background:#2b3a49}
.ln{white-space:pre-wrap;word-break:break-word}
.k-cmd::before{content:'$ ';color:var(--green)}.k-agent::before{content:'AI> ';color:var(--cyan)}.k-agent{color:#fff}
.k-you::before{content:'YOU> ';color:var(--warn)}.k-you{color:#fff}.k-ok{color:var(--green)}.k-bad{color:var(--bad)}.k-warn{color:var(--warn)}.k-dim{color:var(--mut)}
.caret{display:inline-block;width:.6em;height:1.05em;background:var(--green);vertical-align:-.15em}
.stamp{position:absolute;right:calc(var(--u)*2);bottom:calc(var(--u)*2);font-weight:900;font-size:calc(var(--u)*3.6);letter-spacing:.08em;padding:calc(var(--u)*.6) calc(var(--u)*1.8);border:calc(var(--u)*.45) solid;border-radius:calc(var(--u)*1);transform-origin:center;display:flex;gap:calc(var(--u)*1);align-items:center;background:#080b10e8}
.stamp.bad{color:var(--bad)}.stamp.warn{color:var(--warn)}.stamp.ok{color:var(--green)}
.stamp .thumb{width:calc(var(--u)*3.6);height:calc(var(--u)*3.6);fill:currentColor}
.thumbs{display:flex;gap:calc(var(--u)*3);justify-content:center}
.thumbs .thumb{width:calc(var(--u)*13);height:calc(var(--u)*13)}.thumb.up{fill:var(--green)}.thumb.down{fill:var(--bad)}
.sub2{font-size:calc(var(--u)*2.6);font-weight:700;color:#fff;background:#10202b;border-left:calc(var(--u)*.6) solid var(--green);padding:calc(var(--u)*1.2) calc(var(--u)*1.8);border-radius:calc(var(--u)*.8)}
.tone-warn .sub2{border-color:var(--warn)}
.cta{display:inline-block;margin-top:calc(var(--u)*2.4);font-weight:800;font-size:calc(var(--u)*3.6);color:#06130c;background:var(--green);padding:calc(var(--u)*1.4) calc(var(--u)*3);border-radius:calc(var(--u)*1.4)}
.bar{position:absolute;left:0;bottom:0;height:calc(var(--u)*.7);background:var(--green)}
.fine{position:absolute;left:0;right:0;bottom:calc(var(--u)*1.6);text-align:center;color:#6f7d8d;font-size:calc(var(--u)*1.2)}
.tall .fine{bottom:calc(var(--u)*3)}
</style><body class="${fmt}"><div class="wrap" id="w"></div><div class="bar" id="bar"></div>
<svg style="display:none"><symbol id="m" viewBox="0 0 24 24"><path d="M1 21h4V9H1v12zm22-11c0-1.1-.9-2-2-2h-6.31l.95-4.57.03-.32c0-.41-.17-.79-.44-1.06L14.17 1 7.59 7.59C7.22 7.95 7 8.45 7 9v10c0 1.1.9 2 2 2h9c.83 0 1.54-.5 1.84-1.22l3.02-7.05c.09-.23.14-.47.14-.73v-2z"/></symbol></svg>
<script>
const S=${JSON.stringify(scenes)},TOTAL=${total},THUMBUP=${JSON.stringify(THUMB(false))},THUMBDN=${JSON.stringify(THUMB(true))};
const hl=${hl.toString()};
const w=document.getElementById('w'),bar=document.getElementById('bar');let cur=-1;
const ease=x=>1-Math.pow(1-x,3);
function build(i){const s=S[i];cur=i;
 const term=s.term?'<div class="term"><div class="dots"><i></i><i></i><i></i></div><div id="lines"></div>'+(s.stamp?'<div class="stamp '+s.stamp.tone+'" id="stamp"></div>':'')+'</div>':'';
 const th=s.thumbs?'<div class="thumbs">'+(s.thumbs!=='down'?THUMBUP:'')+THUMBDN+'</div>':'';
 const left='<div><div class="head'+(s.term?' has-term':'')+'">'+hl(s.head)+'</div>'+(s.sub?'<div class="sub">'+s.sub+'</div>':'')+(s.cta?'<div class="cta">'+s.cta+'</div>':'')+(s.sub2?'<div class="sub2" id="sub2" style="margin-top:calc(var(--u)*2.4)">'+s.sub2.text+'</div>':'')+'</div>';
 w.className='wrap tone-'+(s.tone||'');
 w.innerHTML='<div class="top"><div class="chip">'+s.kicker+'</div><div class="tag">'+(s.tag||'')+'</div></div><div class="main">'+left+term+th+'</div><div class="brand" style="justify-content:center"><svg><use href="#m"/></svg>ThumbGate</div><div class="fine">${fmt === 'tall' ? '' : ''}'+(s.fine||'Real terminal output, trimmed for length')+'</div>';
 if(!s.term&&!s.stamp)w.querySelector('.fine').remove();
}
window.setT=function(t){
 let i=S.findIndex(s=>t>=s.start&&t<s.start+s.dur);if(i<0)i=S.length-1;
 if(i!==cur)build(i);const s=S[i],lt=t-s.start;
 w.style.opacity=Math.min(1,lt/0.25,(s.dur-lt)/0.2+0.001);
 if(s.term){let h='';for(const l of s.term){if(lt<l.t)continue;let tx=l.text,car='';
   if(l.k==='cmd'||l.k==='agent'){const p=Math.min(1,(lt-l.t)/(l.type||1));tx=l.text.slice(0,Math.ceil(l.text.length*p));if(p<1)car='<span class="caret"></span>';}
   h+='<div class="ln k-'+l.k+'">'+tx.replace(/&/g,'&amp;').replace(/</g,'&lt;')+car+'</div>';}
  document.getElementById('lines').innerHTML=h;}
 const st=document.getElementById('stamp');if(st&&s.stamp){const p=(lt-s.stamp.t);if(p<0)st.style.opacity=0;else{const e=ease(Math.min(1,p/.25));st.style.opacity=1;st.style.transform='scale('+(1.6-.6*e)+') rotate(-4deg)';st.innerHTML=(s.stamp.tone==='bad'?THUMBDN:'')+s.stamp.text;}}
 const s2=document.getElementById('sub2');if(s2&&s.sub2){s2.style.opacity=lt>=s.sub2.t?Math.min(1,(lt-s.sub2.t)/.3):0;}
 bar.style.width=(100*t/TOTAL)+'%';
};
</script>`;

(async () => {
  fs.mkdirSync(outDir, { recursive: true });
  const base = path.join(outDir, `${name}-${fmt}`);
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: SIZE, deviceScaleFactor: 1 });
  await page.setContent(html);
  await page.evaluate(() => document.fonts.ready);
  // poster = a frame from the most telling scene (second to last)
  const atArg = process.argv.find((a) => a.startsWith('--at='));
  const pt = atArg ? Number(atArg.slice(5)) : scenes[scenes.length - 2].start + Math.min(5, scenes[scenes.length - 2].dur - 0.5);
  await page.evaluate((t) => window.setT(t), pt);
  await page.screenshot({ path: `${base}-poster.jpg`, type: 'jpeg', quality: 88 });
  if (!posterOnly) {
    const ff = spawn('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'image2pipe', '-framerate', String(FPS), '-i', '-',
      '-f', 'lavfi', '-i', 'anullsrc=r=44100:cl=stereo', '-shortest', '-c:v', 'libx264', '-preset', 'medium', '-crf', '21', '-pix_fmt', 'yuv420p',
      '-c:a', 'aac', '-b:a', '32k', '-movflags', '+faststart', `${base}.mp4`], { stdio: ['pipe', 'inherit', 'inherit'] });
    const n = Math.round(total * FPS);
    for (let f = 0; f < n; f++) {
      await page.evaluate((t) => window.setT(t), f / FPS);
      const buf = await page.screenshot({ type: 'jpeg', quality: 92 });
      if (!ff.stdin.write(buf)) await new Promise((r) => ff.stdin.once('drain', r));
    }
    ff.stdin.end();
    await new Promise((r) => ff.on('close', r));
    // WebVTT captions from scene headlines (+ follow-up lines)
    const ts = (s) => { const m = Math.floor(s / 60), x = (s % 60).toFixed(3).padStart(6, '0'); return `00:${String(m).padStart(2, '0')}:${x}`; };
    let vtt = 'WEBVTT\n\n';
    scenes.forEach((s, i) => { vtt += `${i + 1}\n${ts(s.start)} --> ${ts(s.start + s.dur - 0.05)}\n${strip(s.head)}${s.sub ? '\n' + s.sub : ''}${s.sub2 ? '\n' + s.sub2.text : ''}\n\n`; });
    fs.writeFileSync(`${base}.vtt`, vtt);
    // Mux WebVTT as a selectable soft-caption track, retaining the standalone VTT.
    const captioned = `${base}-captioned.mp4`;
    if (fs.existsSync(captioned)) fs.unlinkSync(captioned);
    execFileSync('ffmpeg', ['-i', `${base}.mp4`, '-i', `${base}.vtt`, '-c', 'copy', '-c:s', 'mov_text',
      '-metadata:s:s:0', 'language=eng', captioned], { stdio: 'inherit' });
    fs.renameSync(captioned, `${base}.mp4`);
  }
  await browser.close();
  console.log('done', base, total + 's');
})();
