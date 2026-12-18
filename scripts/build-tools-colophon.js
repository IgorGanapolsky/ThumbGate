#!/usr/bin/env node
'use strict';
// Generates public/tools/colophon.html from git history & file metadata of public/tools/*.html
// Inspired by https://tools.simonwillison.net/colophon
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const TOOLS_DIR = path.join(ROOT, 'public', 'tools');
const REPO_URL = 'https://github.com/IgorGanapolsky/ThumbGate';
const esc = (s) => String(s || '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

function gitCommitsFor(relPath) {
  try {
    const out = execFileSync('git', ['log', '--format=%h\t%ad\t%s', '--date=short', '-n', '10', '--', relPath], { cwd: ROOT, encoding: 'utf8' }).trim();
    return out ? out.split('\n').map((line) => { const [sha, date, subject] = line.split('\t'); return { sha, date, subject }; }) : [];
  } catch { return []; }
}

function buildColophon() {
  const files = fs.readdirSync(TOOLS_DIR).filter((f) => f.endsWith('.html') && f !== 'index.html' && f !== 'colophon.html').sort();
  const entries = files.map((file) => {
    const abs = path.join(TOOLS_DIR, file);
    const rel = `public/tools/${file}`;
    const html = fs.readFileSync(abs, 'utf8');
    const title = ((html.match(/<title>([^<]+)<\/title>/i) || [])[1] || file).replace(/\s*[—-]\s*ThumbGate Tools$/i, '').trim();
    const desc = ((html.match(/<meta\s+name="description"\s+content="([^"]+)"/i) || [])[1] || '').trim();
    const bytes = Buffer.byteLength(html, 'utf8');
    const externalScripts = (html.match(/<script[^>]+src=/gi) || []).length;
    const commits = gitCommitsFor(rel);
    const slug = file.replace(/\.html$/, '');
    return { slug, file, rel, title, desc, bytes, externalScripts, commits };
  });

  const cards = entries.map((e) => {
    const commitList = e.commits.length
      ? `<ul>${e.commits.map((c) => `<li><a href="${REPO_URL}/commit/${esc(c.sha)}" target="_blank" rel="noopener"><code>${esc(c.sha)}</code></a> · ${esc(c.date)} — ${esc(c.subject)}</li>`).join('')}</ul>`
      : `<p class="muted">Initial release · <a href="${REPO_URL}/blob/main/${esc(e.rel)}" target="_blank" rel="noopener">View source on GitHub</a></p>`;
    return `<article class="tool" id="${esc(e.slug)}">
      <div class="head"><h2><a href="/tools/${esc(e.slug)}">${esc(e.title)}</a></h2><div class="meta"><span>${(e.bytes / 1024).toFixed(1)} KB</span><span>${e.externalScripts === 0 ? '0 external scripts' : `${e.externalScripts} scripts`}</span><a href="${REPO_URL}/blob/main/${esc(e.rel)}" target="_blank" rel="noopener">source</a></div></div>
      <p>${esc(e.desc)}</p>
      <div class="hist"><strong>Development history (${e.commits.length || 1} commit${e.commits.length === 1 ? '' : 's'})</strong>${commitList}</div>
    </article>`;
  }).join('\n');

  const outHtml = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>Colophon — ThumbGate Browser Tools</title>
  <meta name="description" content="Transparent build log, single-file sizes, zero-network verification, and git commit history for every ThumbGate browser utility.">
  <style>
    :root { --bg:#080c12; --panel:#101722; --line:#253145; --text:#eef3f9; --muted:#95a4ba; --green:#56e39f; --cyan:#38d7ff; }
    * { box-sizing:border-box; }
    body { margin:0; font:15.5px/1.6 system-ui,-apple-system,Segoe UI,Roboto,sans-serif; background:var(--bg); color:var(--text); }
    a { color:var(--cyan); text-decoration:none; } a:hover { text-decoration:underline; }
    .shell { width:min(calc(100% - 32px), 900px); margin:0 auto; padding:28px 0 64px; }
    h1 { margin:12px 0 10px; font-size:clamp(28px,4vw,40px); letter-spacing:-0.03em; }
    .tool { padding:20px; border:1px solid var(--line); border-radius:14px; background:var(--panel); margin-top:16px; }
    .head { display:flex; justify-content:space-between; align-items:baseline; gap:12px; flex-wrap:wrap; }
    .head h2 { margin:0; font-size:20px; }
    .meta { display:flex; gap:10px; font:700 12px/1 ui-monospace,SFMono-Regular,Menlo,monospace; color:var(--green); }
    .muted { color:var(--muted); font-size:14px; }
    .hist { margin-top:12px; padding-top:12px; border-top:1px solid var(--line); font-size:13.5px; color:var(--muted); }
    .hist ul { margin:6px 0 0; padding-left:18px; }
    code { font-family:ui-monospace,SFMono-Regular,Menlo,monospace; background:#090d14; padding:2px 5px; border-radius:4px; }
  </style>
</head>
<body>
  <main class="shell">
    <div><a href="/tools">← All ThumbGate Tools</a> · <a href="/">Home</a></div>
    <h1>ThumbGate Tools Colophon</h1>
    <p class="muted">Every utility under <code>/tools</code> is a single self-contained HTML file with zero build step, zero external runtime scripts, and zero server uploads—so you can audit hooks, redact secrets, and inspect DPO logs without data ever leaving your machine. Generated deterministically by <code>scripts/build-tools-colophon.js</code> (${entries.length} tools).</p>
    ${cards}
  </main>
</body>
</html>
`;
  const outPath = path.join(TOOLS_DIR, 'colophon.html');
  fs.writeFileSync(outPath, outHtml, 'utf8');
  return { outPath, count: entries.length };
}

if (require.main === module) {
  const res = buildColophon();
  console.log(`Built ${res.outPath} (${res.count} tools)`);
}
module.exports = { buildColophon };
