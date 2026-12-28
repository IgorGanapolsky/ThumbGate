const { test, expect } = require('@playwright/test');
const fs = require('node:fs');
const path = require('node:path');

test('mobile research form restores only opted-in answers, then clears the draft on receipt', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 800 });
  const html = fs.readFileSync(path.join(__dirname, '../../public/how-it-works.html'), 'utf8');
  const requests = [];
  await page.route('**/*', route => {
    const req = route.request();
    if (req.url() === 'https://engineers.test/how-it-works') {
      return route.fulfill({ contentType: 'text/html', body: html });
    }
    if (req.url() === 'https://engineers.test/api/engineer-answers') {
      requests.push(new URLSearchParams(req.postData()));
      return route.fulfill({ json: { ok: true, id: 'abcd1234' } });
    }
    return route.abort();
  });
  await page.goto('https://engineers.test/how-it-works');
  const form = page.locator('#eq-form');
  await form.locator('#eq-next').click();
  await form.locator('[name=q2]').fill('[TEST] replay the failing case');
  await expect(form.locator('#eq-progress')).toHaveText('1 of 5 answered');
  await form.locator('#eq-draft').check();
  await form.locator('#eq-open').click();
  await form.locator('[name=contact]').fill('example@example.invalid');
  await form.locator('[name=consent]').check();
  await form.locator('[name=quote]').check();
  await page.reload();
  await expect(form.locator('[name=q2]')).toHaveValue('[TEST] replay the failing case');
  await form.locator('#eq-open').click();
  await expect(form.locator('[name=contact]')).toHaveValue('');
  await expect(form.locator('[name=consent]')).not.toBeChecked();
  await expect(form.locator('[name=quote]')).not.toBeChecked();
  await form.locator('button[type=submit]').click();
  expect(requests).toHaveLength(0);
  await form.locator('[name=consent]').check();
  await form.locator('button[type=submit]').click();
  await expect(form.locator('#eq-status')).toContainText('abcd1234');
  expect(requests).toHaveLength(1);
  expect(requests[0].get('q2')).toBe('[TEST] replay the failing case');
  expect(requests[0].has('quote')).toBe(false);
  await page.reload();
  await expect(form.locator('#eq-progress')).toHaveText('0 of 5 answered');
});
