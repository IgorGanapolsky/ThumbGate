#!/usr/bin/env node
// ThumbGate brand kit renderer. Usage:
//   node marketing/brand-kit/render.js <template> <spec.json> <out.png>
//   node marketing/brand-kit/render.js <template> <spec.json> <out.json> --fragment   (for in-page attach, see page-attach.js)
// Templates: cover | flow | meme | quote | chart
// Charts take ONLY real numbers you pass in the spec; cite the source in spec.source.
'use strict';
const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright');

const C = { bg: '#080b10', panel: '#0f1520', line: '#1d2838', ink: '#eaf1f8', mute: '#8fa0b3', green: '#56e39f', cyan: '#38d7ff', red: '#ff6b6b' };
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const mark = fs.readFileSync(path.join(__dirname, '..', '..', 'public/assets/brand/thumbgate-mark.svg'), 'utf8');
const markUri = 'data:image/svg+xml;base64,' + Buffer.from(mark).toString('base64');

// Returns an XHTML-safe fragment (self-contained: inline <style>, data-URI logo) so it can be
// rendered by Playwright here OR rasterised inside any page via SVG foreignObject (see page-attach.js).
const base = (w, h, body, extra = '') => `<div class="tgroot" style="width:${w}px;height:${h}px"><style>
.tgroot{box-sizing:border-box;position:relative;overflow:hidden;background:${C.bg};color:${C.ink};font-family:Inter,'Helvetica Neue',Arial,sans-serif}
.tgroot *{box-sizing:border-box;margin:0}
.tgroot .glow{position:absolute;left:0;top:0;right:0;bottom:0;background:radial-gradient(900px 500px at 85% -10%,rgba(56,215,255,.16),transparent),radial-gradient(700px 400px at -5% 110%,rgba(86,227,159,.13),transparent)}
.tgroot .brand{position:absolute;left:56px;bottom:40px;display:flex;align-items:center;font-weight:700;font-size:26px;letter-spacing:.2px}
.tgroot .brand img{width:40px;height:40px;margin-right:12px}.tgroot .url{position:absolute;right:56px;bottom:46px;color:${C.green};font-weight:700;font-size:24px}
${extra}</style><div class="glow"></div>${body}
<div class="brand"><img src="${markUri}"/>ThumbGate</div><div class="url">thumbgate.ai</div></div>`;

const T = {
  cover: (s) => ({ w: 1200, h: s.h || 800, html: base(1200, s.h || 800, `
    <div style="position:absolute;left:64px;top:${s.h ? 60 : 90}px;right:64px">
    <div style="color:${C.cyan};font-weight:700;font-size:26px;letter-spacing:3px;text-transform:uppercase;margin-bottom:28px">${esc(s.kicker || 'Lesson from running agents')}</div>
    <div style="font-size:${s.size || 84}px;font-weight:800;line-height:1.05;letter-spacing:-1.5px">${esc(s.title)}</div>
    ${s.subtitle ? `<div style="margin-top:30px;font-size:34px;color:${C.mute};line-height:1.3">${esc(s.subtitle)}</div>` : ''}</div>`) }),

  // spec: {title, steps:[{label, sub, kind:'do'|'gate'|'person'}], note}
  flow: (s) => {
    const n = s.steps.length, gap = 28, W = 1200, pad = 48, bw = (W - pad * 2 - gap * (n - 1)) / n;
    const col = { do: C.cyan, gate: C.green, person: C.red };
    const boxes = s.steps.map((st, i) => `<div style="position:absolute;left:${pad + i * (bw + gap)}px;top:170px;width:${bw}px;height:250px;background:${C.panel};border:2px solid ${col[st.kind || 'do']};border-radius:20px;padding:22px">
      <div style="color:${col[st.kind || 'do']};font-weight:800;font-size:22px;margin-bottom:10px">${i + 1}</div>
      <div style="font-size:30px;font-weight:800;line-height:1.1">${esc(st.label)}</div>
      <div style="margin-top:12px;font-size:21px;color:${C.mute};line-height:1.3">${esc(st.sub || '')}</div></div>
      ${i < n - 1 ? `<div style="position:absolute;left:${pad + (i + 1) * (bw + gap) - gap}px;top:280px;width:${gap}px;text-align:center;color:${C.mute};font-size:30px">›</div>` : ''}`).join('');
    return { w: 1200, h: 675, html: base(1200, 675, `<div style="position:absolute;left:48px;top:48px;right:48px;font-size:44px;font-weight:800;letter-spacing:-.5px">${esc(s.title)}</div>${boxes}
      ${s.note ? `<div style="position:absolute;left:48px;right:48px;top:450px;font-size:26px;color:${C.mute}">${esc(s.note)}</div>` : ''}`) };
  },

  // spec: {top:{who,text}, bottom:{who,text}, caption}
  meme: (s) => ({ w: 1080, h: 1080, html: base(1080, 1080, `
    <div style="position:absolute;left:48px;right:48px;top:48px;height:330px;background:${C.panel};border:2px solid ${C.line};border-radius:24px;padding:36px">
      <div style="color:${C.red};font-weight:800;font-size:26px;letter-spacing:2px">${esc(s.top.who)}</div>
      <div style="margin-top:18px;font-size:64px;font-weight:800;line-height:1.12">${esc(s.top.text)}</div></div>
    <div style="position:absolute;left:48px;right:48px;top:410px;height:330px;background:${C.panel};border:2px solid ${C.green};border-radius:24px;padding:36px">
      <div style="color:${C.green};font-weight:800;font-size:26px;letter-spacing:2px">${esc(s.bottom.who)}</div>
      <div style="margin-top:18px;font-size:64px;font-weight:800;line-height:1.12">${esc(s.bottom.text)}</div></div>
    ${s.caption ? `<div style="position:absolute;left:48px;right:48px;top:770px;font-size:30px;color:${C.mute}">${esc(s.caption)}</div>` : ''}`) }),

  quote: (s) => ({ w: 1200, h: 675, html: base(1200, 675, `
    <div style="position:absolute;left:72px;top:40px;font-size:200px;color:${C.green};font-weight:800;line-height:1">“</div>
    <div style="position:absolute;left:72px;right:72px;top:190px;font-size:${s.size || 66}px;font-weight:800;line-height:1.12;letter-spacing:-1px">${esc(s.text)}</div>
    ${s.attribution ? `<div style="position:absolute;left:72px;top:520px;font-size:26px;color:${C.mute}">${esc(s.attribution)}</div>` : ''}`) }),

  // spec: {title, unit, source, bars:[{label, value}]}  real data only
  chart: (s) => {
    const max = Math.max(...s.bars.map((b) => b.value)) || 1, n = s.bars.length, area = 360, bw = Math.min(110, (1000 - n * 20) / n);
    const bars = s.bars.map((b, i) => { const h = Math.round((b.value / max) * area); const x = 100 + i * (bw + 20);
      return `<div style="position:absolute;left:${x}px;top:${150 + area - h}px;width:${bw}px;height:${h}px;background:linear-gradient(${C.green},${C.cyan});border-radius:10px 10px 0 0"></div>
      <div style="position:absolute;left:${x - 10}px;width:${bw + 20}px;top:${150 + area - h - 36}px;text-align:center;font-weight:800;font-size:26px">${esc(b.value)}</div>
      <div style="position:absolute;left:${x - 10}px;width:${bw + 20}px;top:${150 + area + 12}px;text-align:center;font-size:20px;color:${C.mute}">${esc(b.label)}</div>`; }).join('');
    return { w: 1200, h: 675, html: base(1200, 675, `<div style="position:absolute;left:56px;top:40px;font-size:40px;font-weight:800">${esc(s.title)}</div>
      <div style="position:absolute;left:56px;right:56px;top:560px;border-top:1px solid ${C.line}"></div>${bars}
      <div style="position:absolute;left:300px;right:260px;bottom:50px;text-align:center;font-size:18px;color:${C.mute}">Source: ${esc(s.source)}</div>`) };
  },
};

(async () => {
  const [tpl, specFile, out] = process.argv.slice(2);
  if (!T[tpl] || !specFile || !out) { console.error('usage: render.js <cover|flow|meme|quote|chart> <spec.json> <out.png>'); process.exit(2); }
  const spec = JSON.parse(fs.readFileSync(specFile, 'utf8'));
  if (tpl === 'chart' && !spec.source) { console.error('chart spec needs "source" (real data only)'); process.exit(2); }
  const { w, h, html } = T[tpl](spec);
  if (process.argv[5] === '--fragment') { fs.writeFileSync(out, JSON.stringify({ w, h, html })); console.log('wrote fragment', out); return; }
  const b = await chromium.launch(); const p = await b.newPage({ viewport: { width: w, height: h }, deviceScaleFactor: 1 });
  await p.setContent('<!doctype html><meta charset="utf-8"><body style="margin:0">' + html); await p.waitForTimeout(150); await p.screenshot({ path: out }); await b.close(); console.log('wrote', out);
})();
