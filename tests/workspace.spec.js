'use strict';
const { test, expect } = require('@playwright/test');
const ts = require('./test-server');

test.beforeAll(async () => { await ts.start(); });
test.afterAll(async () => { await ts.stop(); });

test('templates, shortcuts and modal focus work on a small screen', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 740 });
  await page.goto(ts.getBase());
  await page.click('[data-starter="reviewer"]');
  await expect(page.locator('#prompt')).toHaveValue(/Review the latest commit/);
  await expect(page.locator('#role')).toHaveValue('reviewer');
  await page.click('[data-modal="help"]');
  await expect(page.getByRole('dialog')).toHaveAccessibleName('Keyboard shortcuts');
  await expect(page.locator('[data-modal-close]')).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(page.locator('[data-modal="help"]')).toBeFocused();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(360);
});

test('stop all updates rows and open drawer live and permits a new run', async ({ page }) => {
  ts.setControl('hang');
  await page.goto(ts.getBase());
  await expect(page.locator('#targets .active')).toHaveCount(1);
  await page.fill('#prompt', 'Running task');
  await page.click('#submit');
  const row = page.locator('.task-row').filter({ hasText: 'Running task' });
  await expect(row.locator('.status-pill')).toHaveText('running');
  await expect(page.locator('#stopAll')).toBeEnabled();
  page.once('dialog', dialog => dialog.accept());
  await page.click('#stopAll');
  await expect(row.locator('.status-pill')).toHaveText('cancelled');
  await expect(page.locator('#stopAll')).toBeDisabled();
  await page.click('.routes a[href="#new"]');
  await page.fill('#prompt', 'Follow up');
  await page.click('#submit');
  const next = page.locator('.task-row').filter({ hasText: 'Follow up' });
  await expect(next.locator('.status-pill')).toHaveText('running');
  await next.locator('.task-title').click();
  await expect(page.locator('#drawerStatus')).toHaveText('running');
  page.once('dialog', dialog => dialog.accept());
  await page.click('[data-daction="stop"]');
  await expect(page.locator('#drawerStatus')).toHaveText('cancelled');
  await page.keyboard.press('Escape');
  ts.setControl('ok');
  await page.fill('#prompt', 'Last task');
  await page.click('#submit');
  await expect(page.locator('.task-row').filter({ hasText: 'Last task' }).locator('.status-pill')).toHaveText('done');
});

test('quota settings remain accessible and send one update per click', async ({ page }) => {
  await page.goto(ts.getBase());
  await page.waitForSelector('.agent-card');
  await page.click('[data-modal="settings"]');
  await page.click('[data-modal="quota"]');
  let requests = 0;
  page.on('request', req => { if (req.url().endsWith('/api/quota/account1')) requests++; });
  const account = page.locator('[data-qcard="account1"]');
  for (const limit of ['210', '200']) {
    await account.locator('[data-q="limit"]').fill(limit);
    await account.locator('[data-qact="set-limit"]').click();
    await expect(account.locator('h3')).toContainText('/' + limit);
  }
  expect(requests).toBe(2);
});
