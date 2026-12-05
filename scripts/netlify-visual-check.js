#!/usr/bin/env node
'use strict';

// Visual check for Netlify PR previews. Serves the rendered static site built
// from the base branch and from the PR (deploy/netlify/build.sh), screenshots
// the changed pages on desktop and mobile, and reports how much of each page
// changed. Writes base/head/diff PNGs plus results.json to the output folder.
//
// Usage: node scripts/netlify-visual-check.js --base <dist> --head <dist> --out <dir> page.html [...]

const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');

const VIEWPORTS = [
  { name: 'desktop', width: 1280, height: 800 },
  { name: 'mobile', width: 390, height: 844 },
];
const MAX_HEIGHT = 4000;
const MAX_PAGES = 6;
const DEFAULT_PAGES = ['index.html', 'pricing.html'];

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css',
  '.js': 'text/javascript',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};

function parseArgs(argv) {
  const opts = { pages: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--base' || arg === '--head' || arg === '--out') opts[arg.slice(2)] = argv[(i += 1)];
    else opts.pages.push(arg);
  }
  return opts;
}

// public/foo.html -> foo.html; keeps only top-level or nested .html pages, at most MAX_PAGES.
function pickPages(changedFiles) {
  const pages = [];
  for (const file of changedFiles) {
    const rel = String(file).trim().replace(/^public\//, '');
    if (!rel.endsWith('.html') || rel.includes('..') || rel === String(file).trim()) continue;
    if (!pages.includes(rel)) pages.push(rel);
  }
  return (pages.length ? pages : DEFAULT_PAGES).slice(0, MAX_PAGES);
}

function serve(root) {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://local');
    let file = path.join(root, decodeURIComponent(url.pathname));
    if (!file.startsWith(root)) {
      res.writeHead(403).end();
      return;
    }
    if (fs.existsSync(file) && fs.statSync(file).isDirectory()) file = path.join(file, 'index.html');
    if (!fs.existsSync(file) && fs.existsSync(`${file}.html`)) file = `${file}.html`;
    if (!fs.existsSync(file)) {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, { 'content-type': TYPES[path.extname(file)] || 'application/octet-stream' });
    fs.createReadStream(file).pipe(res);
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

async function shoot(page, url) {
  await page.goto(url, { waitUntil: 'networkidle', timeout: 30000 }).catch(() => {});
  await page.addStyleTag({
    // Media load and buffer at different speeds on each run; hide them but keep their box, so layout still counts.
    content: '*,*::before,*::after{animation:none!important;transition:none!important;caret-color:transparent!important}'
      + 'video,iframe,canvas,audio{visibility:hidden!important}',
  }).catch(() => {});
  await page.waitForTimeout(300);
  const height = Math.min(MAX_HEIGHT, await page.evaluate(() => document.documentElement.scrollHeight));
  const width = page.viewportSize().width;
  return page.screenshot({ clip: { x: 0, y: 0, width, height }, fullPage: true });
}

// Compares two PNGs inside the browser (canvas), so no image library is needed.
async function compare(page, basePng, headPng) {
  return page.evaluate(async ([a, b]) => {
    const load = (b64) => new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = reject;
      img.src = `data:image/png;base64,${b64}`;
    });
    const [ia, ib] = await Promise.all([load(a), load(b)]);
    const w = Math.max(ia.width, ib.width);
    const h = Math.max(ia.height, ib.height);
    const pixels = (img) => {
      const c = document.createElement('canvas');
      c.width = w;
      c.height = h;
      const ctx = c.getContext('2d');
      ctx.fillStyle = '#ff00ff';
      ctx.fillRect(0, 0, w, h);
      ctx.drawImage(img, 0, 0);
      return ctx.getImageData(0, 0, w, h).data;
    };
    const pa = pixels(ia);
    const pb = pixels(ib);
    const out = document.createElement('canvas');
    out.width = w;
    out.height = h;
    const octx = out.getContext('2d');
    const diff = octx.createImageData(w, h);
    let changed = 0;
    for (let i = 0; i < pa.length; i += 4) {
      const delta = Math.abs(pa[i] - pb[i]) + Math.abs(pa[i + 1] - pb[i + 1]) + Math.abs(pa[i + 2] - pb[i + 2]);
      if (delta > 48) {
        changed += 1;
        diff.data.set([255, 0, 80, 255], i);
      } else {
        const g = (pb[i] + pb[i + 1] + pb[i + 2]) / 3;
        diff.data.set([g, g, g, 60], i);
      }
    }
    octx.putImageData(diff, 0, 0);
    return {
      changedPixels: changed,
      // Round only for display; any changed pixel keeps a non-zero percentage.
      changedPct: changed ? Math.max(0.01, Math.round((changed / (w * h)) * 10000) / 100) : 0,
      heightChanged: ia.height !== ib.height,
      diffPng: out.toDataURL('image/png').split(',')[1],
    };
  }, [basePng.toString('base64'), headPng.toString('base64')]);
}

async function run(opts) {
  const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright-core');
  const out = path.resolve(opts.out || 'visual-check');
  fs.mkdirSync(out, { recursive: true });
  const pages = pickPages(opts.pages.map((p) => (p.startsWith('public/') ? p : `public/${p}`)));
  const [baseServer, headServer] = await Promise.all([serve(path.resolve(opts.base)), serve(path.resolve(opts.head))]);
  const origin = (server) => `http://127.0.0.1:${server.address().port}`;
  const browser = await chromium.launch();
  const results = [];
  try {
    for (const vp of VIEWPORTS) {
      const context = await browser.newContext({ viewport: { width: vp.width, height: vp.height }, reducedMotion: 'reduce' });
      // Only the two local servers are reachable, so third-party scripts cannot add noise.
      await context.route(/^https?:\/\/(?!127\.0\.0\.1)/, (route) => route.abort());
      const page = await context.newPage();
      for (const name of pages) {
        const exists = (dir) => fs.existsSync(path.join(path.resolve(dir), name));
        const entry = { page: name, viewport: vp.name };
        const stem = `${name.replace(/[^\w.-]+/g, '_')}.${vp.name}`;
        if (!exists(opts.head)) {
          entry.status = 'removed';
          fs.writeFileSync(path.join(out, `${stem}.base.png`), await shoot(page, `${origin(baseServer)}/${name}`));
        } else if (!exists(opts.base)) {
          entry.status = 'new';
          fs.writeFileSync(path.join(out, `${stem}.head.png`), await shoot(page, `${origin(headServer)}/${name}`));
        } else {
          const basePng = await shoot(page, `${origin(baseServer)}/${name}`);
          const headPng = await shoot(page, `${origin(headServer)}/${name}`);
          const result = await compare(page, basePng, headPng);
          fs.writeFileSync(path.join(out, `${stem}.base.png`), basePng);
          fs.writeFileSync(path.join(out, `${stem}.head.png`), headPng);
          if (result.changedPixels > 0) fs.writeFileSync(path.join(out, `${stem}.diff.png`), Buffer.from(result.diffPng, 'base64'));
          entry.changedPct = result.changedPct;
          entry.heightChanged = result.heightChanged;
          entry.status = result.changedPixels > 0 || result.heightChanged ? 'changed' : 'same';
        }
        results.push(entry);
      }
      await context.close();
    }
  } finally {
    await browser.close();
    baseServer.close();
    headServer.close();
  }
  fs.writeFileSync(path.join(out, 'results.json'), `${JSON.stringify(results, null, 2)}\n`);
  return results;
}

// One entry per page: the larger of the desktop and mobile change.
function summarize(results) {
  const byPage = new Map();
  for (const r of results) {
    const prev = byPage.get(r.page);
    if (!prev || (r.changedPct || 0) > (prev.changedPct || 0) || r.status === 'new' || r.status === 'removed') {
      byPage.set(r.page, { page: r.page, status: r.status, changedPct: r.changedPct || 0 });
    }
  }
  return [...byPage.values()];
}

module.exports = { parseArgs, pickPages, summarize, run };

if (require.main === module) {
  run(parseArgs(process.argv.slice(2)))
    .then((results) => {
      for (const s of summarize(results)) console.log(`${s.page}: ${s.status}${s.changedPct ? ` ${s.changedPct}%` : ''}`);
    })
    .catch((err) => {
      console.error(err);
      process.exit(1);
    });
}
