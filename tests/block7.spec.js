const { test, expect } = require('@playwright/test');
const ts = require('./test-server');

const XSS = '<img src=x onerror="window.__xss=1">';

async function api(method, p, body) {
  const res = await fetch(ts.getBase() + p, {
    method,
    headers: { 'X-NK-Token': ts.getToken(), 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  return res.json();
}

test.describe('Block 7: bug-fix regressions (isolated HOME)', () => {
  test.beforeAll(async () => { await ts.start(); });
  test.afterAll(async () => { await ts.stop(); });
  test('esc() escapes HTML in task rows (no XSS)', async ({ page }) => {
    const r = await api('POST', '/api/tasks', { prompt: 'XSS check ' + XSS, accounts: ['account1'], worktree: false });
    const id = r.tasks[0].id;
    await api('POST', '/api/tasks/' + id + '/cancel', {});
    await page.goto(ts.getBase());
    await page.waitForSelector('#taskList .task-row', { timeout: 15000 });
    const row = page.locator('.task-row', { hasText: 'XSS check' }).first();
    await row.waitFor({ timeout: 15000 });
    const html = await row.locator('.task-title').innerHTML();
    expect(html).not.toContain('<img');
    expect(html).toContain('&lt;img');
    expect(await page.evaluate(() => window.__xss)).toBeUndefined();
  });

  test('theme defaults to prefers-color-scheme when no localStorage', async ({ page }) => {
    await page.emulateMedia({ colorScheme: 'light' });
    await page.addInitScript(() => localStorage.removeItem('nk-theme'));
    await page.goto(ts.getBase());
    await page.waitForSelector('.agent-card', { timeout: 15000 });
    expect(await page.evaluate(() => document.documentElement.dataset.theme)).toBe('light');
  });

  test('aria-checked follows toggle click', async ({ page }) => {
    await page.goto(ts.getBase());
    await page.click('#adjust');
    await page.waitForSelector('label:has(#orchestrate) .toggle', { timeout: 15000 });
    const before = await page.locator('#orchestrate').getAttribute('aria-checked');
    await page.locator('label:has(#orchestrate) .toggle').click();
    await page.waitForTimeout(200);
    const after = await page.locator('#orchestrate').getAttribute('aria-checked');
    expect(after).toBe(before === 'true' ? 'false' : 'true');
    await page.locator('label:has(#orchestrate) .toggle').click();
  });

  test('drawer close timer is cancelled on reopen (source check)', async ({ page }) => {
    await page.goto(ts.getBase());
    const src = await page.evaluate(async () => await (await fetch('/app.js')).text());
    expect(src).toContain('clearTimeout(state.drawerCloseTimer)');
    expect(src).toContain('if (!state.drawer) { d.hidden = true;');
  });

  test('ASCII background reuses the canvas without continuous drawing', async ({ page }) => {
    await page.goto(ts.getBase());
    await page.click('.top-actions [data-modal="settings"]');
    const canvas = page.locator('#asciiCanvas');
    for (let i = 0; i < 2; i++) {
      await page.uncheck('#setAscii');
      await expect(canvas).toBeHidden();
      await page.check('#setAscii');
      await expect(canvas).toBeVisible();
    }
    await expect(canvas).toHaveCount(1);
    const painted = await canvas.evaluate(el => {
      const ctx = el.getContext('2d');
      return ctx.getImageData(0, 0, el.width, el.height).data.some(v => v > 0);
    });
    expect(painted).toBe(true);
    const src = await page.evaluate(async () => (await fetch('/app.js')).text());
    expect(src).not.toContain('requestAnimationFrame(asciiLoop)');
  });

  test('free-model overload message shown in task row and drawer', async ({ page }) => {
    ts.setControl('free-overload');
    await api('POST', '/api/tasks', { prompt: 'overload check', accounts: ['account1'], model: 'kilo/particle-ai/particle-1:free', worktree: false });
    await new Promise(res => setTimeout(res, 700));
    ts.setControl('ok');
    await page.goto(ts.getBase());
    await page.waitForSelector('.task-row', { timeout: 15000 });
    const row = page.locator('.task-row', { hasText: 'overload check' }).first();
    await row.waitFor({ timeout: 15000 });
    expect(await row.locator('.task-overload').innerText()).toContain('Бесплатная модель перегружена у провайдера');
    await row.click();
    await page.waitForSelector('#drawer:not([hidden])', { timeout: 10000 });
    expect(await page.locator('#drawerMeta').innerText()).toContain('Бесплатная модель перегружена у провайдера');
  });
});
