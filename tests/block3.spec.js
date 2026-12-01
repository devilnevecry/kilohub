const { test, expect } = require('@playwright/test');
const ts = require('./test-server');

const TEST_KEY = 'sk-ui-mask-test-key-abcdefghijklmnop';

async function api(method, p, body) {
  const res = await fetch(ts.getBase() + p, {
    method,
    headers: { 'X-NK-Token': ts.getToken(), 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  return res.json();
}

test.describe('Block 3: provider key UI (isolated HOME)', () => {
  test.beforeAll(async () => { await ts.start({ providers: true }); });
  test.afterAll(async () => { await ts.stop(); });
  test('key field defaults to password and toggles to text', async ({ page }) => {
    await page.goto(ts.getBase());
    await page.waitForSelector('.agent-card', { timeout: 15000 });
    await page.locator('.agent-card').first().click();
    await page.waitForSelector('#pvKey', { timeout: 15000 });
    expect(await page.locator('#pvKey').getAttribute('type')).toBe('password');
    await page.locator('#pvKeyToggle').click();
    expect(await page.locator('#pvKey').getAttribute('type')).toBe('text');
    await page.locator('#pvKeyToggle').click();
    expect(await page.locator('#pvKey').getAttribute('type')).toBe('password');
  });

  test('masked key shown in bindings, plaintext never in DOM or API', async ({ page }) => {
    // Create a local-only provider + binding for the UI check (idempotent setup).
    await api('DELETE', '/api/providers/ui-mask-p', {});
    await api('POST', '/api/providers', {
      id: 'ui-mask-p', type: 'custom', name: 'UI Mask', defaultModel: 'm-ui', baseUrl: 'http://127.0.0.1:9'
    });
    const added = await api('POST', '/api/agents/account1/providers', {
      providerId: 'ui-mask-p', model: 'm-ui', priority: 99, key: TEST_KEY
    });
    expect(added.ok).toBe(true);

    const bindings = await api('GET', '/api/agents/account1/providers');
    const b = bindings.bindings.find(x => x.id === added.id);
    expect(b.keySet).toBe(true);
    expect(b.key).toBe('••••••••');
    expect(JSON.stringify(bindings)).not.toContain(TEST_KEY);

    const cfg = await api('GET', '/api/agents/account1/provider-config');
    expect(JSON.stringify(cfg)).not.toContain(TEST_KEY);

    await page.goto(ts.getBase());
    await page.waitForSelector('.agent-card', { timeout: 15000 });
    await page.locator('[data-agent="account1"]').click();
    await page.waitForSelector('.provider-binding', { timeout: 15000 });
    const dom = await page.locator('#modalRoot').innerText();
    expect(dom).toContain('••••••••');
    expect(dom).not.toContain(TEST_KEY);

    await api('DELETE', '/api/agents/account1/providers/' + added.id, {});
    await api('DELETE', '/api/providers/ui-mask-p', {});
  });
});
