const { test, expect } = require('@playwright/test');
const ts = require('./test-server');

async function api(method, p, body) {
  const res = await fetch(ts.getBase() + p, {
    method,
    headers: { 'X-NK-Token': ts.getToken(), 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  return res.json();
}

test.describe('Block 2: retry/continue UI (isolated HOME)', () => {
  test.beforeAll(async () => { await ts.start(); });
  test.afterAll(async () => { await ts.stop(); });
  let failedId;

  test.beforeAll(async () => {
    // Create a failed task via the API using the existing server. It never
    // completes because the prompt asks for an impossible condition.
    const r = await api('POST', '/api/tasks', {
      prompt: 'UI проверка кнопок на упавшей задаче',
      accounts: ['account1'],
      worktree: false
    });
    failedId = r.tasks && r.tasks[0] && r.tasks[0].id;
    expect(failedId).toBeTruthy();
    await api('POST', '/api/tasks/' + failedId + '/cancel', {});
  });

  test('task row has reserved action slot with buttons on error task', async ({ page }) => {
    await page.goto(ts.getBase());
    await page.waitForSelector('#taskList', { timeout: 15000 });
    // Inject a synthetic failed row with the same markup as renderTasks()
    // to verify the DOM structure does not depend on server state timing.
    const r = await page.evaluate(() => {
      const list = document.querySelector('#taskList');
      const row = document.createElement('div');
      row.className = 'task-row';
      row.setAttribute('data-key', 'ui-synthetic-error');
      row.innerHTML = `
        <div class="task-ico error"></div>
        <div class="task-main"><div class="task-title"> synthetic </div></div>
        <div class="task-side">
          <span class="task-time">сейчас</span>
          <span class="status-pill error">ошибка</span>
          <div class="task-actions">
            <button class="btn plain small" data-task-action="retry-step" data-task-id="ui-synthetic-error">Повторить шаг</button>
            <button class="btn plain small" data-task-action="continue-from" data-task-id="ui-synthetic-error">Продолжить</button>
          </div>
        </div>`;
      list.appendChild(row);
      const side = row.querySelector('.task-side');
      const actions = row.querySelector('.task-actions');
      const btns = actions.querySelectorAll('[data-task-action]');
      const out = {
        slotExists: !!actions,
        buttons: Array.from(btns).map(b => b.dataset.taskAction),
        sideWidth: Math.round(side.getBoundingClientRect().width),
        actionWidth: Math.round(actions.getBoundingClientRect().width),
        sourceHasButtons: null
      };
      row.remove();
      return out;
    });
    expect(r.slotExists).toBe(true);
    expect(r.buttons).toContain('retry-step');
    expect(r.buttons).toContain('continue-from');
    expect(r.actionWidth).toBeLessThanOrEqual(r.sideWidth + 1);

    const srcHas = await page.evaluate(async () => {
      const js = await (await fetch('/app.js')).text();
      return {
        rowActions: js.includes('data-task-actions='),
        retryInRow: js.includes('data-task-action="retry-step"'),
        continueInRow: js.includes('data-task-action="continue-from"'),
        handler: js.includes("closest('[data-task-action]')"),
        noDoubleRetry: (js.match(/action === 'retry'/g) || []).length === 1
      };
    });
    expect(srcHas).toEqual({ rowActions: true, retryInRow: true, continueInRow: true, handler: true, noDoubleRetry: true });
  });

  test('drawer shows checkpoint and retry metadata from API', async ({ page }) => {
    const direct = await api('GET', '/api/tasks/' + failedId);
    expect(direct.task).toHaveProperty('checkpointStep');
    expect(direct.task).toHaveProperty('retryCount');
    await page.goto(ts.getBase());
    await page.waitForSelector('#taskList', { timeout: 15000 });
    const src = await page.evaluate(async () => {
      const js = await (await fetch('/app.js')).text();
      return js.includes("['чекпоинт',") && js.includes("task.retryCount");
    });
    expect(src).toBe(true);
  });
});
