// @ts-check
'use strict';

// Interactive diagrams on /whitepaper: open full screen, zoom (buttons, wheel, keyboard), pan (drag, arrows),
// select a component, close on Esc, keyboard-only use, touch tap, and a static print layout.
// Set WHITEPAPER_SHOTS_DIR to also save screenshots of the expanded and zoomed states.
const { test, expect } = require('@playwright/test');
const fs = require('node:fs');
const path = require('node:path');

const SHOTS = process.env.WHITEPAPER_SHOTS_DIR || '';
async function shot(page, name) {
  if (!SHOTS) return;
  fs.mkdirSync(SHOTS, { recursive: true });
  await page.screenshot({ path: path.join(SHOTS, name) });
}
const viewBox = (page) => page.locator('#wp-lb-stage svg').getAttribute('viewBox');
const zoom = async (page) => Number(await page.locator('#wp-lightbox').getAttribute('data-zoom'));

test.describe('whitepaper diagrams', () => {
  test('open, zoom, pan, select a component, close', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto('/whitepaper');
    await expect(page.locator('h1')).toContainText('pre-execution gate');
    await expect(page.locator('figure.dg')).toHaveCount(7);

    const fig = page.locator('#fig-architecture');
    await fig.scrollIntoViewIfNeeded();
    await fig.click();
    const lb = page.locator('#wp-lightbox');
    await expect(lb).toBeVisible();
    await expect(page.locator('#wp-lb-title')).toHaveText(/Figure 2/);
    await expect(page.locator('#wp-lb-zoom')).toHaveText('100%');
    await shot(page, 'lightbox-expanded-desktop.png');

    await page.locator('.lb-tools [data-a="in"]').click();
    await page.locator('.lb-tools [data-a="in"]').click();
    expect(await zoom(page)).toBeCloseTo(1.5625, 2);

    const stage = page.locator('#wp-lb-stage');
    const box = await stage.boundingBox();
    if (!box) throw new Error('no stage box');
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.wheel(0, -400);
    expect(await zoom(page)).toBeGreaterThan(1.6);

    const before = await viewBox(page);
    await page.mouse.move(box.x + 200, box.y + 200);
    await page.mouse.down();
    await page.mouse.move(box.x + 320, box.y + 260, { steps: 6 });
    await page.mouse.up();
    expect(await viewBox(page)).not.toBe(before);
    await shot(page, 'lightbox-zoomed-desktop.png');

    await page.locator('.lb-tools [data-a="reset"]').click();
    await expect(page.locator('#wp-lb-zoom')).toHaveText('100%');

    await stage.locator('[data-part="hook"] rect').click();
    await expect(stage.locator('[data-part="hook"]')).toHaveClass(/sel/);
    const panel = page.locator('#wp-lb-panel');
    await expect(panel).toBeVisible();
    await expect(page.locator('#wp-lb-ptitle')).toHaveText('Hook');
    await expect(page.locator('#wp-lb-plink')).toHaveAttribute('href', '#hooks');
    await shot(page, 'lightbox-component-selected-desktop.png');

    await page.locator('.lb-tools [data-a="fit"]').click();
    expect(await zoom(page)).toBeGreaterThan(0.5);

    await page.keyboard.press('Escape');
    await expect(lb).toBeHidden();
    await expect(fig).toBeFocused();
  });

  test('section link in the panel closes the viewer and jumps to the section', async ({ page }) => {
    await page.goto('/whitepaper');
    await page.locator('#fig-override').click();
    await page.locator('#wp-lb-stage [data-part="o-server"] rect').click();
    await page.locator('#wp-lb-plink').click();
    await expect(page.locator('#wp-lightbox')).toBeHidden();
    await expect(page).toHaveURL(/#override$/);
  });

  test('keyboard only: Enter opens, arrows pan, +/- zoom, Tab and Enter select, Esc closes', async ({ page }) => {
    await page.goto('/whitepaper');
    const fig = page.locator('#fig-decision');
    await fig.focus();
    await page.keyboard.press('Enter');
    await expect(page.locator('#wp-lightbox')).toBeVisible();
    await expect(page.locator('#wp-lb-stage')).toBeFocused();
    const v0 = await viewBox(page);
    await page.keyboard.press('ArrowRight');
    expect(await viewBox(page)).not.toBe(v0);
    await page.keyboard.press('+');
    expect(await zoom(page)).toBeCloseTo(1.25, 2);
    await page.keyboard.press('-');
    expect(await zoom(page)).toBeCloseTo(1, 2);
    let found = false;
    for (let i = 0; i < 20 && !found; i += 1) {
      await page.keyboard.press('Tab');
      found = await page.evaluate(() => !!(document.activeElement && document.activeElement.classList && document.activeElement.classList.contains('part')));
    }
    expect(found).toBe(true);
    await page.keyboard.press('Enter');
    await expect(page.locator('#wp-lb-panel')).toBeVisible();
    await page.keyboard.press('Escape');
    await page.keyboard.press('Escape');
    await expect(page.locator('#wp-lightbox')).toBeHidden();
    await expect(fig).toBeFocused();
  });

  test('mobile: tap opens, tap selects, close button works', async ({ browser }) => {
    const context = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 });
    const page = await context.newPage();
    await page.goto('/whitepaper');
    const fig = page.locator('#fig-learning');
    await fig.scrollIntoViewIfNeeded();
    await fig.tap();
    await expect(page.locator('#wp-lightbox')).toBeVisible();
    await shot(page, 'lightbox-expanded-mobile.png');
    await page.locator('.lb-tools [data-a="in"]').tap();
    await page.locator('.lb-tools [data-a="in"]').tap();
    await page.locator('#wp-lb-stage [data-part="l-replay"] rect').tap();
    await expect(page.locator('#wp-lb-panel')).toBeVisible();
    await expect(page.locator('#wp-lb-ptitle')).toHaveText('30-day replay');
    await shot(page, 'lightbox-zoomed-mobile.png');
    await page.locator('.lb-tools [data-a="close"]').tap();
    await expect(page.locator('#wp-lightbox')).toBeHidden();
    await context.close();
  });

  test('two-finger pinch zooms and one-finger drag pans (touch pointer events)', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto('/whitepaper');
    await page.locator('#fig-override').click();
    await expect(page.locator('#wp-lightbox')).toBeVisible();
    const result = await page.evaluate(() => {
      const stage = document.getElementById('wp-lb-stage');
      const r = stage.getBoundingClientRect();
      const cx = r.left + r.width / 2;
      const cy = r.top + r.height / 2;
      const fire = (type, id, x, y) => stage.dispatchEvent(new PointerEvent(type, { pointerId: id, pointerType: 'touch', clientX: x, clientY: y, bubbles: true, isPrimary: id === 1 }));
      const zoomOf = () => Number(document.getElementById('wp-lightbox').getAttribute('data-zoom'));
      const z0 = zoomOf();
      fire('pointerdown', 1, cx - 40, cy);
      fire('pointerdown', 2, cx + 40, cy);
      for (let i = 1; i <= 10; i += 1) { fire('pointermove', 1, cx - 40 - i * 8, cy); fire('pointermove', 2, cx + 40 + i * 8, cy); }
      fire('pointerup', 1, cx - 120, cy);
      fire('pointerup', 2, cx + 120, cy);
      const z1 = zoomOf();
      const vb0 = stage.querySelector('svg').getAttribute('viewBox');
      fire('pointerdown', 3, cx, cy);
      for (let i = 1; i <= 6; i += 1) fire('pointermove', 3, cx + i * 10, cy + i * 5);
      fire('pointerup', 3, cx + 60, cy + 30);
      const vb1 = stage.querySelector('svg').getAttribute('viewBox');
      return { z0, z1, panned: vb0 !== vb1 };
    });
    expect(result.z1).toBeGreaterThan(result.z0 * 2);
    expect(result.panned).toBe(true);
    await page.keyboard.press('Escape');
    await expect(page.locator('#wp-lightbox')).toBeHidden();
  });

  test('contents collapse on narrow screens and come back when the window widens', async ({ page }) => {
    await page.setViewportSize({ width: 800, height: 900 });
    await page.goto('/whitepaper');
    const link = page.locator('.toc a[href="#threat-model"]');
    await expect(link).toBeHidden();
    await expect(page.locator('.toc summary')).toBeVisible();
    await page.setViewportSize({ width: 1300, height: 900 });
    await expect(link).toBeVisible();
    await page.setViewportSize({ width: 800, height: 900 });
    await expect(link).toBeHidden();
  });

  test('trust-boundary diagram: open, select the gate, link goes to its section', async ({ page }) => {
    await page.goto('/whitepaper');
    await page.locator('#fig-threat').click();
    await expect(page.locator('#wp-lightbox')).toBeVisible();
    await page.locator('#wp-lb-stage [data-part="t-gate"] rect').click();
    await expect(page.locator('#wp-lb-ptitle')).toHaveText('ThumbGate');
    await expect(page.locator('#wp-lb-plink')).toHaveAttribute('href', '#decision');
    await page.keyboard.press('Escape'); // first Esc clears the selection
    await page.keyboard.press('Escape');
    await expect(page.locator('#wp-lightbox')).toBeHidden();
  });

  test('the cookie banner never covers the open viewer, and comes back on close', async ({ page }) => {
    await page.goto('/whitepaper');
    await page.evaluate(() => { const b = document.createElement('div'); b.id = 'tg-consent'; b.textContent = 'banner'; b.style.cssText = 'position:fixed;left:0;right:0;bottom:0;z-index:2147483647'; document.body.appendChild(b); });
    await page.locator('#fig-architecture').click();
    await expect(page.locator('#tg-consent')).toBeHidden();
    await page.locator('#wp-lightbox button[aria-label*="Close" i]').first().click();
    await expect(page.locator('#tg-consent')).toBeVisible();
  });

  test('print layout shows static diagrams and hides the viewer', async ({ page }) => {
    await page.goto('/whitepaper');
    await page.emulateMedia({ media: 'print' });
    await expect(page.locator('#wp-lightbox')).toBeHidden();
    await expect(page.locator('.toc')).toBeHidden();
    await expect(page.locator('#fig-architecture svg')).toBeVisible();
    await expect(page.locator('#fig-architecture .expand')).toBeHidden();
  });

  for (const [id, part, title, section] of [
    ['fig-audit', 'audit-broad', 'Morning baseline', 'eval-gate'],
    ['fig-latency', 'latency-warm', 'Warm process', 'eval-latency'],
  ]) {
    test(id + ' opens from the footer and returns focus on Escape', async ({ page }) => {
      await page.goto('/whitepaper');
      const link = page.locator('footer a[href="#' + id + '"]');
      await link.click();
      await expect(page.locator('#wp-lightbox')).toBeVisible();
      await expect(page.locator('#wp-lb-stage [data-part="' + part + '"]')).toBeVisible();
      await expect(page).toHaveURL(new RegExp('#' + id + '$'));
      await page.keyboard.press('Escape');
      await expect(page.locator('#wp-lightbox')).toBeHidden();
      await expect(link).toBeFocused();
      await expect(page).toHaveURL(/\/whitepaper$/);
    });

    test(id + ' preserves the previous section across Back and Forward', async ({ page }) => {
      await page.goto('/whitepaper#threat-model');
      const viewer = page.locator('#wp-lightbox');
      await page.locator('footer a[href="#' + id + '"]').click();
      await expect(viewer).toBeVisible();
      await page.goBack();
      await expect(page).toHaveURL(/#threat-model$/);
      await expect(viewer).toBeHidden();
      await page.goForward();
      await expect(page).toHaveURL(new RegExp('#' + id + '$'));
      await expect(viewer).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(viewer).toBeHidden();
      await expect(page).toHaveURL(/#threat-model$/);
    });

    test(id + ' opens from a link and explains the selected measurements', async ({ page }) => {
      await page.goto('/whitepaper#' + id);
      await expect(page.locator('#wp-lightbox')).toBeVisible();
      await page.locator('#wp-lb-stage [data-part="' + part + '"]').press('Enter');
      await expect(page.locator('#wp-lb-ptitle')).toHaveText(title);
      await expect(page.locator('#wp-lb-plink')).toHaveAttribute('href', '#' + section);
      await page.locator('#wp-lb-plink').click();
      await expect(page.locator('#wp-lightbox')).toBeHidden();
      await expect(page).toHaveURL(new RegExp('#' + section + '$'));
    });
  }

  test('the results and tables stay readable on a narrow screen without JavaScript', async ({ browser, baseURL }) => {
    const page = await browser.newPage({ javaScriptEnabled: false, baseURL, viewport: { width: 320, height: 720 } });
    try {
      await page.goto('/whitepaper');
      for (const id of ['fig-audit', 'fig-latency']) {
        await expect(page.locator('#' + id + ' svg')).toBeVisible();
        await expect(page.locator('#' + id + ' .expand')).toHaveCount(0);
      }
      await expect(page.locator('#eval-gate + .tbl')).toContainText('45 / 59');
      await expect(page.locator('#eval-latency ~ .tbl').first()).toContainText('21.8 ms');
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320);
    } finally {
      await page.close();
    }
  });

  test('two real touch points zoom the latency chart', async ({ page, browserName }) => {
    test.skip(browserName !== 'chromium', 'CDP touch input requires Chromium');
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto('/whitepaper#fig-latency');
    const stage = page.locator('#wp-lb-stage');
    await expect(stage).toBeVisible();
    const rect = await stage.boundingBox();
    if (!rect) throw new Error('Missing diagram viewport');
    const x = rect.x + rect.width / 2;
    const y = rect.y + rect.height / 2;
    const session = await page.context().newCDPSession(page);
    try {
      await session.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 2 });
      for (const [type, radius] of [['touchStart', 40], ['touchMove', 80], ['touchEnd', 0]]) {
        await session.send('Input.dispatchTouchEvent', {
          type, touchPoints: radius ? [{ x: x - radius, y, id: 1 }, { x: x + radius, y, id: 2 }] : [],
        });
      }
      await expect.poll(() => zoom(page)).toBeCloseTo(2, 1);
    } finally {
      await session.detach();
    }
  });
});
