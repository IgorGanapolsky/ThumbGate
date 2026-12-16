const { test, expect } = require('@playwright/test');

async function dragCanvas(page, viewport, touch) {
  await viewport.scrollIntoViewIfNeeded();
  const { x, y } = await viewport.evaluate(el => {
    const rect = el.getBoundingClientRect();
    for (const offset of [20, 40, 60, 80]) {
      const x = Math.round(rect.left + rect.width * 0.7);
      const y = Math.round(rect.top + offset);
      const target = document.elementFromPoint(x, y);
      if (el.contains(target) && !target.closest('button')) return { x, y };
    }
    throw new Error('No visible canvas background to drag');
  });
  if (touch) {
    const session = await page.context().newCDPSession(page);
    const dispatch = (type, touchPoints) => session.send('Input.dispatchTouchEvent', { type, touchPoints });
    try {
      await dispatch('touchStart', [{ x, y }]);
      await dispatch('touchMove', [{ x: x - 24, y }]);
      await dispatch('touchMove', [{ x: x - 52, y }]);
      await dispatch('touchEnd', []);
    } finally {
      await session.detach();
    }
  } else {
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x - 52, y, { steps: 5 });
    await page.mouse.up();
  }
}

for (const touch of [false, true]) {
  test.describe(touch ? 'mobile touch' : 'desktop mouse', () => {
    test.use({ isMobile: touch, hasTouch: touch, reducedMotion: 'reduce',
      viewport: touch ? { width: 375, height: 812 } : { width: 1280, height: 850 } });

    test('whitepaper diagrams explain steps, zoom, pan, reset and expand', async ({ page }) => {
      const errors = [];
      page.on('pageerror', error => errors.push(error.message));
      await page.goto('/whitepaper');
      const diagrams = page.locator('figure[data-diagram]');
      await expect(diagrams).toHaveCount(3);
      const activate = button => touch ? button.tap() : button.click();
      const overflow = () => page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
      expect(await overflow()).toBeLessThanOrEqual(0);

      // The expanded figure moves into the dialog, so its document index changes.
      for (const id of ['figure-1', 'figure-2', 'figure-3']) {
        const figure = page.locator('#' + id);
        const viewport = figure.locator('.viewport');
        const scene = figure.locator('.scene');
        const action = name => figure.locator('button[data-action="' + name + '"]');
        const steps = figure.locator('button[data-step]');
        const detail = figure.locator('[data-detail]');
        await expect(viewport).toHaveAttribute('tabindex', '0');
        await activate(steps.first());
        await expect(detail).toHaveText(/\S/);
        const first = await detail.innerText();
        await activate(steps.nth(1));
        await expect(detail).not.toHaveText(first);
        await expect(detail).toHaveText(/\S/);

        const width = () => scene.evaluate(el => el.getBoundingClientRect().width);
        const transform = () => scene.evaluate(el => el.style.transform);
        await activate(action('reset'));
        const initial = await transform();
        const originalWidth = await width();
        await activate(action('zoom-in'));
        await expect.poll(width).toBeGreaterThan(originalWidth);
        const enlarged = await width();
        const beforeDrag = await transform();
        await dragCanvas(page, viewport, touch);
        await expect.poll(transform).not.toBe(beforeDrag);
        await activate(action('zoom-out'));
        await expect.poll(width).toBeLessThan(enlarged);
        await activate(action('reset'));
        await expect.poll(transform).toBe(initial);

        await activate(action('expand'));
        await expect(figure).toHaveClass(/\bexpanded\b/);
        expect(await overflow()).toBeLessThanOrEqual(0);
        await activate(action('zoom-in'));
        const beforeKey = await transform();
        await viewport.press('ArrowRight');
        await expect.poll(transform).not.toBe(beforeKey);
        await page.keyboard.press('Escape');
        await expect(figure).not.toHaveClass(/\bexpanded\b/);
        await expect(action('expand')).toBeFocused();
      }
      expect(errors).toEqual([]);
    });
  });
}
test('pinch zoom and keyboard shortcuts work without intercepting normal page scrolling', async ({ page }) => {
  await page.goto('/whitepaper#figure-1');
  const viewport = page.locator('#figure-1 .viewport');
  const zoom = page.locator('#figure-1 output');
  await viewport.focus();
  await viewport.press('+');
  await expect(zoom).toHaveText('125%');
  await viewport.press('0');
  await expect(zoom).toHaveText('100%');
  const rect = await viewport.boundingBox();
  const x = rect.x + rect.width / 2, y = rect.y + 40;
  const session = await page.context().newCDPSession(page);
  try {
    await session.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 2 });
    const pinch = (type, radius) => session.send('Input.dispatchTouchEvent', {
      type, touchPoints: radius ? [{ x: x - radius, y, id: 1 }, { x: x + radius, y, id: 2 }] : []
    });
    await pinch('touchStart', 40);
    await pinch('touchMove', 80);
    await pinch('touchEnd');
    await expect(zoom).toHaveText('200%');
  } finally {
    await session.detach();
  }
  await page.mouse.move(x, y);
  const top = await page.evaluate(() => window.scrollY);
  await page.mouse.wheel(0, 110);
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThan(top);
  await expect(zoom).toHaveText('200%');
});

test('the paper is legible when scripting is unavailable', async ({ browser, baseURL }) => {
  const page = await browser.newPage({ javaScriptEnabled: false, baseURL });
  try {
    await page.goto('/whitepaper');
    await expect(page.locator('figure .fallback:visible')).toHaveCount(3);
    await expect(page.locator('figure .tools:visible')).toHaveCount(0);
    await expect(page.locator('figure [data-step]:visible')).toHaveCount(9);
  } finally {
    await page.close();
  }
});
