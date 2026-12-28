const { test, expect } = require('@playwright/test');
const ts = require('./test-server');

const SECRET = '123456:BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB';

async function api(method, p, body) {
  const res = await fetch(ts.getBase() + p, {
    method,
    headers: { 'X-NK-Token': ts.getToken(), 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  return res.json();
}

test.describe('Block 4: Telegram settings UI (isolated HOME)', () => {
  test.beforeAll(async () => { await ts.start(); });
  test.afterAll(async () => { await ts.stop(); });
  test.beforeEach(async () => {
    await api('POST', '/api/telegram', {
      enabled: true, chatId: '-1000000000000',
      botTokens: { account1: SECRET, account5: SECRET }
    });
  });

  test('settings render after load: listeners attached, masked secrets, status', async ({ page }) => {
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    await page.goto(ts.getBase());
    await page.waitForSelector('.agent-card', { timeout: 15000 });
    await page.locator('[data-modal="settings"]').click();
    await page.locator('#setSync').waitFor({ timeout: 15000 });
    await page.waitForSelector('#tgEnabled', { timeout: 15000 });
    await page.waitForTimeout(500);
    expect(errors).toEqual([]);

    const html = await page.locator('#tgSettings').innerHTML();
    expect(html).toContain('tgTestAccount');
    expect(html).toContain('tgStatus');
    expect(html).not.toContain(SECRET);
    expect(await page.locator('#tgChatId').getAttribute('value')).toBe('••••••••');
    expect(await page.locator('[data-tgtoken="account1"]').getAttribute('value')).toBe('••••••••');
    expect(await page.locator('[data-tgtoken="account5"]').count()).toBe(1);

    const before = (await api('GET', '/api/telegram')).config.enabled;
    await page.locator('#tgEnabled').click();
    expect((await api('GET','/api/telegram')).config.enabled).toBe(before);
    await Promise.all([page.waitForResponse(r=>r.url().endsWith('/api/telegram')&&r.request().method()==='POST'),page.locator('#tgSave').click()]);
    const after = (await api('GET', '/api/telegram')).config.enabled;
    expect(after).toBe(!before);
    await page.locator('#tgEnabled').click();
    await Promise.all([page.waitForResponse(r=>r.url().endsWith('/api/telegram')&&r.request().method()==='POST'),page.locator('#tgSave').click()]);
  });

  test('GET /api/telegram exposes no secrets', async () => {
    const r = await api('GET', '/api/telegram');
    const text = JSON.stringify(r);
    expect(text).not.toContain(SECRET);
    expect(r.config.botTokens.account1).toBe('••••••••');
  });
});
