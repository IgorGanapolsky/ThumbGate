#!/usr/bin/env node
'use strict';
// v4 "one thing at a time" explainer: a presentation-style flow chart of three squares.
//   node render4.js <wide|tall> <light|dark> [outDir] [--poster-only] [--at=SECONDS]
// Rules (Igor + Hank, 24 Dec 2026): state the problem alone, pause ~2.5 s, show empty squares joined by arrows,
// then each action changes its square's colour FIRST, and only then its icon and words appear; the arrow to the
// next square moves after that. Nothing new appears until the last thing has been read, and a caption is never on
// screen at the same moment as new on-screen words. Colour key: red mistake, amber warning, green safe, blue the
// person's action. Every square also has an icon and a word, so colour is never the only cue.
// Voice: Piper (free, offline) en_US-lessac-medium, slowed, with a pause after each sentence.
const { chromium } = require('playwright');
const { spawn, execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const [fmt = 'wide', theme = 'light', outDir = path.join(__dirname, 'out'), probId = 'invoices'] = process.argv.slice(2).filter((a) => !a.startsWith('--'));
const posterOnly = process.argv.includes('--poster-only');
const atArg = process.argv.find((a) => a.startsWith('--at='));
const FPS = 30;
const SIZE = fmt === 'tall' ? { width: 1080, height: 1920 } : { width: 1920, height: 1080 };
const U = fmt === 'tall' ? 13 : 14;
const MODEL = process.env.PIPER_MODEL || '/tmp/tts/en_US-lessac-medium.onnx';
fs.mkdirSync(outDir, { recursive: true });
const audioDir = path.join(os.tmpdir(), 'tg-audio-v5-' + probId); fs.mkdirSync(audioDir, { recursive: true });
const probe = (f) => Number(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', f]).toString());
const words = (s) => s.trim().split(/\s+/).length;

// One problem per video (Igor, 24 Dec 2026): the third square is green with the true outcome.
const GEN = 'This time, your AI was warned first.';
const PROBS = {
  invoices: { p: 'Your AI deleted your Invoices folder.', s1: 'Deleted Invoices', s2: 'You type thumbs down', s3: 'Stopped', s3icon: 'stop', note: 'With blocking turned on.', close: 'This time, your Invoices folder is safe.', retry: 'Later, your AI tries again.', foot: 'Example. Blocking is a setting you turn on.' },
  report: { p: 'Your AI sent last month\'s numbers.', s1: 'Old numbers sent', s2: 'You type thumbs down', s3: 'Saved', close: GEN, retry: 'Later, your AI tries again.' },
  forgets: { p: 'Your AI forgot what you told it yesterday.', s1: 'Forgot your rule', s2: 'You tell it once', s3: 'Saved', close: GEN, retry: 'Later, your AI tries again.' },
  contract: { p: 'Your AI edited a file you said to leave alone.', s1: 'Edited contract', s2: 'You type thumbs down', s3: 'Saved', close: GEN, retry: 'Later, your AI tries again.' },
  chapter: { p: 'Your AI rewrote your chapter.', s1: 'Overwrote chapter 3', s2: 'You type thumbs down', s3: 'Saved', close: GEN, retry: 'Later, your AI tries again.' },
};
const P = PROBS[probId]; if (!P) throw new Error('unknown problem ' + probId);
const B = [
  { id: 'p1', problem: P.p, say: 'Here is the problem. ' + P.p },
  { id: 'pause', silent: 1.8 },
  { id: 'chart', chart: 1, silent: 1.2 },
  { id: 's1color', chart: 1, sq: [1, 0, 0], silent: 0.9 },
  { id: 's1label', chart: 1, sq: [2, 0, 0], lab: P.s1 },
  { id: 's2color', chart: 1, sq: [2, 1, 0], arrow: 1, silent: 1.3 },
  { id: 's2label', chart: 1, sq: [2, 2, 0], arrow: 1, lab: P.s2 },
];
B.push({ id: 'retry', chart: 1, sq: [2, 2, 0], arrow: 1, cap: P.retry, say: P.retry });
if (P.note) B.push({ id: 'note', chart: 1, sq: [2, 2, 0], arrow: 1, cap: P.note, say: P.note });
B.push(
  { id: 's3color', chart: 1, sq: [2, 2, 1], arrow: 2, silent: 1.3, keepcap: P.note },
  { id: 's3label', chart: 1, sq: [2, 2, 2], arrow: 2, lab: P.s3, keepcap: P.note },
  { id: 'saved', chart: 1, sq: [2, 2, 2], arrow: 2, cap: 'Your correction has been saved safely.', say: 'Your correction has been saved safely.' },
  { id: 'c4', chart: 1, sq: [2, 2, 2], arrow: 2, cap: P.close, say: P.close },
  { id: 'end', end: 1, cap: 'Free to start. No account.', silent: 3.5 },
);

let acc = 0;
const beats = B.map((b, i) => {
  let ad = 0; let mp3 = null;
  if (b.say) {
    mp3 = path.join(audioDir, `b${i}.wav`); const txt = path.join(audioDir, `b${i}.txt`);
    if (!fs.existsSync(mp3) || !fs.existsSync(txt) || fs.readFileSync(txt, 'utf8') !== b.say) {
      execFileSync('python3', ['-m', 'piper', '-m', MODEL, '--length-scale', '1.18', '--sentence-silence', '0.7', '-f', mp3], { input: b.say, stdio: ['pipe', 'pipe', 'pipe'] });
      fs.writeFileSync(txt, b.say);
    }
    ad = probe(mp3);
  }
  const text = b.problem || b.cap || b.lab || '';
  const hold = text ? Math.max(0.5 + ad + 1.2, words(text) * 0.8 + 1.0, b.lab ? 3.2 : 0) : 0;
  const dur = b.silent || hold;
  if (b.lab) b.say = null;
  const o = { ...b, mp3, ad, dur, start: acc, idx: i }; acc += dur; return o;
});
const total = acc;

const ICONS = {
  check: '<circle cx="12" cy="12" r="10" fill="none" stroke="currentColor" stroke-width="2.4"/><path d="M7 12.5l3.2 3.2L17 8.8" fill="none" stroke="currentColor" stroke-width="2.8" stroke-linecap="round" stroke-linejoin="round"/>',
  x: '<circle cx="12" cy="12" r="10" fill="none" stroke="currentColor" stroke-width="2.4"/><path d="M8 8l8 8M16 8l-8 8" stroke="currentColor" stroke-width="2.6" stroke-linecap="round"/>',
  thumb: '<g transform="rotate(180 12 12)"><path fill="currentColor" d="M1 21h4V9H1v12zm22-11c0-1.1-.9-2-2-2h-6.31l.95-4.57.03-.32c0-.41-.17-.79-.44-1.06L14.17 1 7.59 7.59C7.22 7.95 7 8.45 7 9v10c0 1.1.9 2 2 2h9c.83 0 1.54-.5 1.84-1.22l3.02-7.05c.09-.23.14-.47.14-.73v-2z"/></g>',
  stop: '<path d="M8 2h8l6 6v8l-6 6H8l-6-6V8z" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linejoin="round"/><path d="M7 12h10" stroke="currentColor" stroke-width="3" stroke-linecap="round"/>',
  warn: '<path d="M12 3L2 21h20L12 3z" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linejoin="round"/><path d="M12 10v5M12 18v.5" stroke="currentColor" stroke-width="2.8" stroke-linecap="round"/>',
};
const SQ = [
  { tone: 'red', icon: 'x', word: P.s1 },
  { tone: 'blue', icon: 'thumb', word: P.s2 },
  { tone: 'green', icon: P.s3icon || 'check', word: P.s3 },
];

const html = `<!doctype html><meta charset="utf-8"><style>
:root{--u:${U}px}
body.dark{--bg:#0b1118;--tx:#f2f6fa;--mut:#9fb0c1;--nb:#3a4a5a;--nf:#111a23;--red:#ff7a7a;--redf:#3a1a1d;--blue:#6cc0ff;--bluef:#11283b;--amber:#ffd166;--amberf:#3a2f10;--green:#5eeaa7;--greenf:#10372f}
body.light{--bg:#f6f8fb;--tx:#0f1b2a;--mut:#46566a;--nb:#9aa9ba;--nf:#ffffff;--red:#b3202a;--redf:#fdeceb;--blue:#0a5db5;--bluef:#e6f0fb;--amber:#7a4d00;--amberf:#fff1cf;--green:#0b6e43;--greenf:#e3f6ec}
*{box-sizing:border-box;margin:0}
body{width:${SIZE.width}px;height:${SIZE.height}px;background:var(--bg);color:var(--tx);font-family:Inter,system-ui,sans-serif;overflow:hidden;position:relative}
body.light{background:radial-gradient(120% 90% at 20% 0%,#e3edf7 0%,#f8fafc 60%)}
body.dark{background:radial-gradient(120% 90% at 20% 0%,#12232f 0%,#080b10 60%)}
#w{position:absolute;inset:0;padding:calc(var(--u)*3.4) calc(var(--u)*4.4) calc(var(--u)*3);display:flex;flex-direction:column}
.tall #w{padding:calc(var(--u)*8) calc(var(--u)*4) calc(var(--u)*6)}
.brand{display:flex;align-items:center;justify-content:flex-end;gap:calc(var(--u)*.7);font-weight:800;font-size:calc(var(--u)*3.4)}
.brand svg{width:calc(var(--u)*4.4);height:calc(var(--u)*4.4);fill:var(--green)}
.stage{flex:1;display:flex;flex-direction:column;justify-content:center;align-items:center;min-height:0;position:relative}
.problem{text-wrap:balance;position:absolute;inset:0;display:flex;align-items:center;justify-content:center;text-align:center;font-weight:800;line-height:1.18;letter-spacing:-.01em;font-size:calc(var(--u)*6.2);padding:0 calc(var(--u)*2)}
.tall .problem{font-size:calc(var(--u)*6.4)}
.chart{display:flex;align-items:center;justify-content:center;gap:calc(var(--u)*1.2);width:100%}
.tall .chart{flex-direction:column;gap:calc(var(--u)*1)}
.sq{width:calc(var(--u)*35);height:calc(var(--u)*31);border:calc(var(--u)*.4) solid var(--nb);border-radius:calc(var(--u)*2);background:var(--nf);display:flex;flex-direction:column;align-items:center;justify-content:center;gap:calc(var(--u)*1.2);text-align:center;padding:calc(var(--u)*1.2)}
.tall .sq{width:calc(var(--u)*68);height:calc(var(--u)*24)}
.sq svg{width:calc(var(--u)*10.5);height:calc(var(--u)*10.5)}
.tall .sq svg{width:calc(var(--u)*11);height:calc(var(--u)*11)}
.sq .w{font-weight:800;font-size:calc(var(--u)*4.7);line-height:1.1}
.arrow{position:relative;width:calc(var(--u)*8);height:calc(var(--u)*3);flex:none;color:var(--tx)}
.arrow svg{width:100%;height:100%;display:block}
.tall .arrow{width:calc(var(--u)*3);height:calc(var(--u)*9)}
.tall .arrow svg{position:absolute;left:50%;top:50%;width:calc(var(--u)*9);height:calc(var(--u)*3);transform:translate(-50%,-50%) rotate(90deg)}
.cap{text-wrap:balance;position:absolute;left:0;right:0;bottom:calc(var(--u)*4);text-align:center;font-weight:800;font-size:calc(var(--u)*4.6);line-height:1.2;padding:0 calc(var(--u)*1)}
.tall .cap{font-size:calc(var(--u)*4.6)}
.chartwrap{position:absolute;left:0;right:0;top:0;bottom:calc(var(--u)*17);display:flex;align-items:center}
.tall .chartwrap{top:calc(var(--u)*12);bottom:calc(var(--u)*27)}
.endcard{position:absolute;inset:0;display:flex;flex-direction:column;align-items:center;justify-content:center;text-align:center;gap:calc(var(--u)*3)}
.endcard .big{text-wrap:balance;font-weight:800;font-size:calc(var(--u)*6.2)}
.btn{font-weight:800;font-size:calc(var(--u)*4);color:#fff;background:var(--green);padding:calc(var(--u)*1.4) calc(var(--u)*3);border-radius:calc(var(--u)*1.4)}
.dark .btn{color:#06130c}
.foot{text-align:center;color:var(--mut);font-size:calc(var(--u)*2.6);font-weight:600}
.prog{position:absolute;left:0;bottom:0;height:calc(var(--u)*.6);background:var(--green)}
</style><body class="${fmt} ${theme}"><div id="w"><div class="brand"><svg viewBox="0 0 24 24"><path d="M1 21h4V9H1v12zm22-11c0-1.1-.9-2-2-2h-6.31l.95-4.57.03-.32c0-.41-.17-.79-.44-1.06L14.17 1 7.59 7.59C7.22 7.95 7 8.45 7 9v10c0 1.1.9 2 2 2h9c.83 0 1.54-.5 1.84-1.22l3.02-7.05c.09-.23.14-.47.14-.73v-2z"/></svg>ThumbGate</div>
<div class="stage"><div class="problem" id="problem"></div><div class="chartwrap" id="cw"><div class="chart" id="chart"></div></div><div class="cap" id="cap"></div><div class="endcard" id="end"></div></div>
<div class="foot">Example</div></div><div class="prog" id="prog"></div>
<script>
const FOOT=${JSON.stringify(P.foot || 'Example. A warning guides your AI; it is not a guarantee.')};
const BEATS=${JSON.stringify(beats.map(({ mp3, ...b }) => b))},TOTAL=${total},ICONS=${JSON.stringify(ICONS)},SQ=${JSON.stringify(SQ)};
const $=id=>document.getElementById(id);
const clamp=(x)=>Math.max(0,Math.min(1,x));
const fade=(lt,d)=>clamp(Math.min(lt/.35,(d-lt)/.35));
let built=false;
function build(){let h='';for(let i=0;i<3;i++){h+='<div class="sq" id="sq'+i+'"></div>';if(i<2)h+='<div class="arrow" id="ar'+i+'"><svg viewBox="0 0 100 30" preserveAspectRatio="none"><line x1="2" y1="15" x2="86" y2="15" stroke="currentColor" stroke-width="5" stroke-linecap="round"/><polyline points="74,3 92,15 74,27" fill="none" stroke="currentColor" stroke-width="5" stroke-linecap="round" stroke-linejoin="round"/></svg></div>'}$('chart').innerHTML=h;built=true}
window.setT=function(t){if(!built)build();
 let i=BEATS.findIndex(b=>t>=b.start&&t<b.start+b.dur);if(i<0)i=BEATS.length-1;const b=BEATS[i],lt=t-b.start;
 const pr=$('problem');pr.textContent=b.problem||'';pr.style.opacity=b.problem?fade(lt,b.dur):0;
 const cw=$('cw');cw.style.opacity=b.chart?(b.id==='chart'?clamp(lt/.8):1):0;
 const sq=b.sq||[0,0,0];
 for(let k=0;k<3;k++){const el=$('sq'+k),st=sq[k];
  // a square changes colour first (state 1), and only then its icon and words appear (state 2)
  let c=SQ[k].tone,icon=SQ[k].icon,word=SQ[k].word;
  let colorP=st>=1?(b.id.endsWith('color')?clamp(lt/.7):1):0;
  el.style.borderColor=colorP>0?'var(--'+c+')':'var(--nb)';
  el.style.background=colorP>0?'color-mix(in srgb,var(--'+c+'f) '+Math.round(colorP*100)+'%,var(--nf))':'var(--nf)';
  const lp=st>=2?(b.id==='s'+(k+1)+'label'?clamp((lt-.2)/.6):1):0;
  el.style.color='var(--'+c+')';
  el.innerHTML=lp>0?'<svg viewBox="0 0 24 24" style="opacity:'+lp+'">'+ICONS[icon]+'</svg><div class="w" style="opacity:'+lp+'">'+word+'</div>':'';}
 for(let k=0;k<2;k++){const a=$('ar'+k),sv=a.querySelector('svg');const drawn=(b.arrow||0)>=k+1;const anim=b.id==='s'+(k+2)+'color';
  a.style.opacity=drawn?1:.35;sv.style.clipPath='inset(0 '+(anim?100-100*clamp(lt/.9):0)+'% 0 0)'}
 const cp=$('cap');cp.textContent=b.keepcap||(b.cap&&!b.end?b.cap:'');cp.style.opacity=b.keepcap?1:(b.cap&&!b.end?fade(lt,b.dur):0);
 const en=$('end');en.style.opacity=b.end?clamp(lt/.5):0;en.innerHTML=b.end?'<div class="big">'+b.cap.replace('. ','.<br>')+'</div><div class="btn">thumbgate.ai/install</div><div class="foot">'+FOOT+'</div>':'';
 document.querySelector('#w > .foot').style.opacity=b.end?0:1;$('prog').style.width=(100*t/TOTAL)+'%'};
</script>`;

(async () => {
  const base = path.join(outDir, `${probId}-${fmt}-${theme}`);
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: SIZE, deviceScaleFactor: 1 });
  await page.setContent(html);
  await page.evaluate(() => document.fonts.ready);
  const pt = atArg ? Number(atArg.slice(5)) : total - 4;
  await page.evaluate((t) => window.setT(t), pt);
  await page.screenshot({ path: `${base}-poster.jpg`, type: 'jpeg', quality: 90 });
  if (!posterOnly) {
    const parts = beats.map((s, i) => {
      const out = path.join(audioDir, `p${i}.wav`);
      if (!s.mp3) { execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i', 'anullsrc=r=44100:cl=stereo', '-t', s.dur.toFixed(3), out]); return out; }
      execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-i', s.mp3, '-af', `adelay=500|500,apad=whole_dur=${s.dur.toFixed(3)}`, '-t', s.dur.toFixed(3), '-ar', '44100', '-ac', '2', out]);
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
    const ts = (x) => { const m = Math.floor(x / 60), r = (x % 60).toFixed(3).padStart(6, '0'); return `00:${String(m).padStart(2, '0')}:${r}`; };
    let vtt = 'WEBVTT\n\n'; let c = 1;
    beats.forEach((s) => { const tx = s.problem || s.cap; if (tx) vtt += `${c++}\n${ts(s.start + 0.5)} --> ${ts(s.start + s.dur - 0.05)}\n${tx}\n\n`; });
    fs.writeFileSync(`${base}.vtt`, vtt);
  }
  fs.writeFileSync(`${base}-timeline.json`, JSON.stringify(beats.map(({ mp3, ...b }) => b), null, 1));
  await browser.close();
  console.log('done', base, total.toFixed(1) + 's');
})();
