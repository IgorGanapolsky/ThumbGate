const { test, expect } = require('@playwright/test');
const { AGENTS, starterPrompt, draftLink } = require('../../public/js/connect-panel.js');

// Inspect app links without launching a native client or executing a command.
for (const path of ['/#install', '/install', '/pricing#connect-panel']) {
  test(path + ' keeps the selected client, request, fallback and removal together', async ({ page }) => {
    await page.setViewportSize({ width: 360, height: 800 });
    await page.addInitScript(() => {
      Object.defineProperty(navigator, 'clipboard', {
        value: { writeText: async text => {
          if (window.copyDenied) throw new Error('Clipboard disabled');
          window.copied = text;
        } }
      });
      document.execCommand = () => false;
    });
    await page.goto(path);
    for (const client of AGENTS.slice(0, 2)) {
      const grok = client.id === 'grok';
      if (path === '/#install') {
        await page.locator(grok ? 'label[for="app-grok"]' : 'label[for="app-claude"]').click();
      } else {
        await page.locator('#tg-tab-' + client.id).click();
      }
      const active = page.locator('.tg-setup:visible');
      await expect(active).toHaveCount(1);
      await expect(active).toHaveAttribute('data-client', client.id);
      // The tested terminal command is the main action for both clients.
      await page.evaluate(() => { window.copyDenied = false; });
      await active.getByText(grok ? 'Copy Grok terminal command' : 'Copy terminal command').click();
      await expect.poll(() => page.evaluate(() => window.copied)).toBe(client.initCmd);
      const handoff = active.locator('a[href^="claude:"], a[href^="cursor:"]');
      if (grok) {
        // Only Grok keeps an editor draft, folded away. Claude is terminal only until a desktop run proves it.
        await expect(handoff).toHaveAttribute('href', draftLink(client));
        await active.locator('summary').first().click();
        await handoff.evaluate(a => a.addEventListener('click', e => e.preventDefault(), { once: true }));
        await handoff.click();
        await expect(active.getByRole('status')).toContainText('No draft?');
        const copy = active.locator('[data-copy-prompt]');
        await copy.click();
        await expect.poll(() => page.evaluate(() => window.copied)).toBe(starterPrompt(client));
        await page.evaluate(() => { window.copyDenied = true; });
        await copy.click();
        const draft = active.locator('[data-prompt-for]');
        await expect(draft).toBeVisible();
        await expect(draft).toHaveText(starterPrompt(client));
      } else {
        await expect(handoff).toHaveCount(0);
      }
      // Check and removal stay open next to the terminal command.
      await expect(active.getByText(client.remove, { exact: true })).toBeVisible();
      await expect(active.getByText(grok ? /only the fallback ran/ : client.list, { exact: true })).toBeVisible();
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360);
    }
  });
}

test('manual setup links open the right card even on a direct visit', async ({ page }) => {
  await page.goto('/install#grok');
  await expect(page.locator('#grok')).toBeVisible();
  await expect(page.locator('#tg-tab-grok')).toHaveAttribute('aria-pressed', 'true');
  await page.goto('/install#claude-code-plugin');
  await expect(page.locator('#claude-code-plugin')).toBeVisible();
  await expect(page.locator('#tg-tab-claude-code')).toHaveAttribute('aria-pressed', 'true');
});

test('a phone hands off the selected client without launching a desktop app', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 750 });
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'userAgent', { value: 'Mozilla/5.0 (iPhone)' });
    Object.defineProperty(navigator, 'clipboard', { value: { writeText: async value => { window.copied = value; } } });
  });
  await page.goto('/install');
  for (const client of AGENTS.slice(0, 2)) {
    await page.locator('#tg-tab-' + client.id).click();
    await expect(page.locator('.tg-setup:visible a[href^="claude:"], .tg-setup:visible a[href^="cursor:"]')).toHaveCount(0);
    await page.getByRole('button', { name: 'Copy setup link' }).click();
    const url = 'https://thumbgate.ai/install#setup-' + client.id;
    await expect.poll(() => page.evaluate(() => window.copied)).toBe(url);
    await expect(page.getByText(url, { exact: true })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320);
  }
});

test('desktop handoff opens the requested app without expanding the manual catalog', async ({ page }) => {
  await page.goto('/install#setup-grok');
  await expect(page.locator('#tg-tab-grok')).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('#grok')).not.toBeVisible();
  await page.goto('/install#setup-claude-code');
  await expect(page.locator('#tg-tab-claude-code')).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('#claude-code-plugin')).not.toBeVisible();
});
