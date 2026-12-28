'use strict';
// /play: every label must sit fully inside its square, with room on both sides,
// at 360 px and 390 px phone widths (Hank: older readers; Igor: text spilled out).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');

const page = path.resolve(__dirname, '../public/play.html');
const MIN_GAP = 6; // px of air between the text and the square's edge

test('play.html labels fit inside their squares at 360 and 390 px, light and dark', async (t) => {
  let chromium;
  try { ({ chromium } = require('playwright-core')); } catch { try { ({ chromium } = require('playwright')); } catch { return t.skip('playwright not installed'); } }
  const exe = process.env.CHROMIUM_PATH || (fs.existsSync('/opt/pw-browsers/chromium') ? '/opt/pw-browsers/chromium' : undefined);
  let browser;
  try { browser = await chromium.launch(exe ? { executablePath: exe, args: ['--no-sandbox'] } : {}); } catch { return t.skip('no browser available'); }
  try {
    for (const width of [360, 390]) {
      for (const theme of ['light', 'dark']) {
        for (let seed = 1; seed <= 3; seed += 1) {
          const ctx = await browser.newContext({ viewport: { width, height: 800 } });
          const p = await ctx.newPage();
          await p.route('**/*', (r) => (r.request().url().startsWith('file:') ? r.continue() : r.abort()));
          await p.addInitScript(({ seed: sd, theme: th }) => {
            let a = sd * 2654435761 >>> 0;
            Math.random = () => { a = (a + 0x6D2B79F5) >>> 0; let x = Math.imul(a ^ (a >>> 15), 1 | a); x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x; return ((x ^ (x >>> 14)) >>> 0) / 4294967296; };
            try { localStorage.setItem('tg-theme', th); } catch (e) { /* ignore */ }
          }, { seed, theme });
          await p.goto('file://' + page);
          await p.addStyleTag({ content: '*{transition:none!important;animation:none!important}' });
          const worst = [];
          const check = async (label) => {
            const rows = await p.evaluate((minGap) => [...document.querySelectorAll('.sq')].filter((el) => el.offsetParent && el.textContent.trim()).map((el) => {
              const r = document.createRange(); r.selectNodeContents(el);
              const t = r.getBoundingClientRect(), b = el.getBoundingClientRect();
              const left = t.left - b.left, right = b.right - t.right;
              return { text: el.textContent, left, right, bad: left < minGap || right < minGap };
            }), MIN_GAP);
            for (const row of rows) if (row.bad) worst.push(`${label}: "${row.text}" has ${row.left.toFixed(1)}px / ${row.right.toFixed(1)}px of air`);
          };
          // play three games: thumbs down on everything, on nothing, and "perfect"
          for (const mode of ['down', 'fine', 'right']) {
            if (await p.isVisible('#start')) await p.click('#start'); else await p.click('#again');
            for (let k = 0; k < 4; k += 1) {
              const bad = await p.evaluate(() => /Invoices|old numbers|contract/.test(document.getElementById('s1').textContent));
              const down = mode === 'down' || (mode === 'right' && bad);
              await p.click(down ? '#down' : '#fine');
              await check(`${width}px ${theme} seed ${seed} ${mode} vote ${k}`);
              await p.click('#next');
            }
            await check(`${width}px ${theme} seed ${seed} ${mode} payoff`);
            await p.click('#next'); await check(`${width}px ${theme} seed ${seed} ${mode} payoff result`);
            await p.click('#next'); await check(`${width}px ${theme} seed ${seed} ${mode} end`);
          }
          assert.deepEqual(worst.slice(0, 5), [], `labels too tight:\n${worst.slice(0, 5).join('\n')}`);
          await ctx.close();
        }
      }
    }
  } finally { await browser.close(); }
});

test('play.html names both characters, explains each answer and opens a deep dive at 360 px', async (t) => {
  let chromium;
  try { ({ chromium } = require('playwright-core')); } catch { try { ({ chromium } = require('playwright')); } catch { return t.skip('playwright not installed'); } }
  const exe = process.env.CHROMIUM_PATH || (fs.existsSync('/opt/pw-browsers/chromium') ? '/opt/pw-browsers/chromium' : undefined);
  let browser;
  try { browser = await chromium.launch(exe ? { executablePath: exe, args: ['--no-sandbox'] } : {}); } catch { return t.skip('no browser available'); }
  try {
    const ctx = await browser.newContext({ viewport: { width: 360, height: 800 } });
    const p = await ctx.newPage();
    // Serve public/ from 127.0.0.1 so the character JSON really loads (file:// cannot fetch it).
    const root = path.dirname(page);
    const server = http.createServer((req, res) => {
      const f = path.join(root, decodeURIComponent(req.url.split('?')[0]).replace(/^\/play$/, '/play.html'));
      if (!f.startsWith(root) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) { res.statusCode = 404; return res.end(); }
      res.setHeader('content-type', f.endsWith('.json') ? 'application/json' : f.endsWith('.html') ? 'text/html' : 'application/octet-stream');
      return res.end(fs.readFileSync(f));
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    t.after(() => server.close());
    const origin = `http://127.0.0.1:${server.address().port}`;
    await p.route('**/*', (r) => (r.request().url().startsWith(origin) ? r.continue() : r.abort()));
    const jsonLoaded = p.waitForResponse((r) => /\/play-characters-(light|dark)\.json$/.test(r.url()));
    await p.goto(origin + '/play.html');
    assert.equal((await jsonLoaded).status(), 200, 'character pictures load');
    const noOverflow = async (label) => assert.equal(await p.evaluate(() => document.documentElement.scrollWidth - innerWidth), 0, `${label}: page scrolls sideways`);
    const labels = async () => p.evaluate(() => [...document.querySelectorAll('.lab')].filter((el) => el.offsetParent).map((el) => el.textContent.trim()));
    assert.deepEqual(await labels(), ['Your AI', 'Mr. ThumbGate'], 'intro labels');
    await noOverflow('intro');
    await p.click('#start');
    assert.deepEqual(await labels(), ['Your AI', 'Mr. ThumbGate'], 'round labels');
    assert.equal(await p.isHidden('#why'), true, 'no explanation before the answer');
    await p.click('#fine');
    assert.match(await p.textContent('#why'), /^Why it (was a mistake|was harmless): .{20,}/);
    await noOverflow('result');
    await p.click('#deepRow button');
    assert.equal(await p.isVisible('#deepPanel'), true);
    assert.equal(await p.evaluate(() => ['header', 'main'].every((n) => document.querySelector(n).hasAttribute('inert'))), true, 'page behind the dialog is inert');
    assert.equal(await p.evaluate(() => document.activeElement.id), 'deepClose', 'focus moves to the close button on open');
    await p.keyboard.press('Shift+Tab');
    assert.equal(await p.evaluate(() => !!document.activeElement.closest('#deepPanel')), true, 'focus stays in the dialog');
    assert.match(await p.textContent('#deepAbout'), /In the real tool:/);
    assert.match(await p.textContent('#deepPanel'), /THUMBGATE_THUMBS_DOWN_BLOCKS=1/);
    assert.equal(await p.getAttribute('#deepPanel a.btn', 'href'), 'https://thumbgate.ai/learn/how-thumbs-become-rules');
    await noOverflow('deep dive');
    await p.keyboard.press('Escape');
    assert.equal(await p.isHidden('#deepPanel'), true, 'Escape closes the deep dive');
    assert.equal(await p.evaluate(() => document.querySelector('main').hasAttribute('inert')), false, 'page is live again after closing');
    assert.equal(await p.evaluate(() => !!document.activeElement.closest('#deepRow')), true, 'focus returns to the button that opened it');
    await ctx.close();
  } finally { await browser.close(); }
});
