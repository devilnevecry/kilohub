const { test, expect } = require('@playwright/test');
const fs = require('fs');
const path = require('path');
const ts = require('./test-server');

async function api(method, p, body) {
  const res = await fetch(ts.getBase() + p, {
    method,
    headers: { 'X-NK-Token': ts.getToken(), 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  return { status: res.status, data: await res.json().catch(() => null) };
}

test.describe('Providers are disabled in 1.0.0', () => {
  test.beforeAll(async () => { await ts.start(); }); // default: flag off
  test.afterAll(async () => { await ts.stop(); });

  test('provider UI is hidden and APIs cannot store a key', async ({ page }) => {
    await page.goto(ts.getBase());
    await page.waitForSelector('.agent-card', { timeout: 15000 });
    await page.locator('.agent-card').first().click();
    await page.locator('#agRole').waitFor({ timeout: 15000 });

    expect(await page.locator('#pvKey').count()).toBe(0);
    expect(await page.locator('#pvAdd').count()).toBe(0);
    expect(await page.getByText('Провайдеры LLM').count()).toBe(0);

    const list = await api('GET', '/api/providers');
    expect(list.status).toBe(404);

    const create = await api('POST', '/api/agents/account1/providers', {
      providerId: 'x', model: 'm', key: 'sk-should-never-be-saved'
    });
    expect(create.status).toBe(404);
    expect(fs.existsSync(path.join(ts.HOME, 'data', 'keys'))).toBe(false);
  });
});
