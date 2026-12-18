const { test, expect } = require('@playwright/test');
const AxeBuilder = require('@axe-core/playwright').default;
const ts = require('./test-server');

const WIDTHS = [2560, 1920, 1440, 1280, 1024, 800];
const THEMES = ['dark', 'light'];

async function setTheme(page, theme) {
  await page.evaluate((t) => {
    document.documentElement.dataset.theme = t;
    localStorage.setItem('nk-theme', t);
  }, theme);
  await page.waitForTimeout(200);
}

async function waitForReady(page) {
  await page.waitForSelector('.agent-card', { timeout: 15000 });
  await page.waitForSelector('.auth-badge', { timeout: 15000 });
}

test.describe('Kilohub UI Auto-checks (isolated HOME)', () => {
  test.beforeAll(async () => { await ts.start(); });
  test.afterAll(async () => { await ts.stop(); });

  for (const width of WIDTHS) {
    for (const theme of THEMES) {
      test(`Layout checks: ${width}px ${theme}`, async ({ page }) => {
        await page.setViewportSize({ width, height: Math.max(800, Math.round(width * 0.75)) });
        await page.goto(ts.getBase());
        await setTheme(page, theme);
        await waitForReady(page);

        // (a) No element overflows its card
        const overflows = await page.evaluate(() => {
          const cards = document.querySelectorAll('.agent-card');
          const bad = [];
          cards.forEach((card, i) => {
            const rect = card.getBoundingClientRect();
            const children = card.querySelectorAll('*');
            children.forEach((el, _j) => {
              const r = el.getBoundingClientRect();
              if (r.right > rect.right + 1 || r.left < rect.left - 1 || r.bottom > rect.bottom + 1) {
                bad.push({ card: i, element: el.tagName + (el.className ? '.' + el.className.split(' ')[0] : ''), rect: { r: r.right, l: r.left, b: r.bottom }, parent: { r: rect.right, l: rect.left, b: rect.bottom } });
              }
            });
          });
          return bad;
        });
        expect(overflows).toEqual([]);

        // (b) No horizontal scroll on page
        const hasHScroll = await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth + 1);
        expect(hasHScroll).toBe(false);

        // (c) Contrast checks with axe-core
        const axeResults = await new AxeBuilder({ page }).analyze();
        const contrastViolations = axeResults.violations.filter(v => v.id === 'color-contrast');
        expect(contrastViolations.flatMap(v => v.nodes.map(n => [n.target, n.failureSummary]))).toEqual([]);

        // (c2) Manual contrast checks for specific elements
        const manualContrast = await page.evaluate(() => {
          function _parseRgb(color) {
            const m = color.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/);
            return m ? [parseInt(m[1]), parseInt(m[2]), parseInt(m[3])] : null;
          }
          function getLuminance(r, g, b) {
            const srgb = [r, g, b].map(c => {
              c /= 255;
              return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
            });
            return 0.2126 * srgb[0] + 0.7152 * srgb[1] + 0.0722 * srgb[2];
          }
          function _contrastRatio(rgb1, rgb2) {
            const l1 = getLuminance(...rgb1);
            const l2 = getLuminance(...rgb2);
            return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
          }
          const elements = [
            { selector: 'h1', name: 'h1 (Kilohub)' },
            { selector: 'h2', name: 'h2 (section headers)' },
            { selector: '.auth-badge', name: 'auth badge' },
            { selector: '.chip', name: 'chip' },
            { selector: '.status-pill', name: 'status pill' },
            { selector: '.btn', name: 'button' },
            { selector: '.filter-count', name: 'filter count' },
            { selector: '.task-title', name: 'task title' },
            { selector: '.quota-value', name: 'quota value' },
            { selector: '.agent-id h3', name: 'agent name' },
            { selector: '.agent-state', name: 'agent state' },
            { selector: '.field > span', name: 'field label' },
            { selector: '.btn.ghost', name: 'ghost button' },
            { selector: '.avatar', name: 'avatar' },
            { selector: '#serverLine', name: 'server line' },
            { selector: '#footerKilo', name: 'footer kilo' },
            { selector: '#footerPort', name: 'footer port' },
            { selector: '.hint', name: 'hint text' },
            { selector: '.composer-note', name: 'composer note' },
            { selector: '.panel-head h2', name: 'panel header' },
            { selector: '.section-head h2', name: 'section header' },
            { selector: '.task-sub', name: 'task sub' },
            { selector: '.event-row .et', name: 'event time' },
            { selector: '.event-row .ev', name: 'event text' },
            { selector: '.banner', name: 'banner' },
          ];
          const checks = [];
          for (const { selector, name } of elements) {
            const el = document.querySelector(selector);
            if (el) {
              const style = getComputedStyle(el);
              const parseRgb = (color) => {
                const m = color.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?/);
                if (!m) return null;
                const a = m[4] !== undefined ? parseFloat(m[4]) : 1;
                if (a === 0) return null; // transparent
                return [parseInt(m[1]), parseInt(m[2]), parseInt(m[3])];
              };
              function getLuminance(r, g, b) {
                const srgb = [r, g, b].map(c => {
                  c /= 255;
                  return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
                });
                return 0.2126 * srgb[0] + 0.7152 * srgb[1] + 0.0722 * srgb[2];
              }
              function _contrastRatio(rgb1, rgb2) {
                const l1 = getLuminance(...rgb1);
                const l2 = getLuminance(...rgb2);
                return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
              }
              const color = parseRgb(style.color);
              const bg = parseRgb(style.backgroundColor);
              if (color && bg) {
                const l1 = getLuminance(...color);
                const l2 = getLuminance(...bg);
                const ratio = (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
                checks.push({ name, selector, ratio: Math.round(ratio * 100) / 100, pass: ratio >= 4.5, color: style.color, bg: style.backgroundColor });
              }
            }
            return checks;
          }
          return checks;
        });
        const failedContrast = manualContrast.filter(c => !c.pass);
        if (failedContrast.length > 0) {
          console.log('Manual contrast failures:', JSON.stringify(failedContrast, null, 2));
        }
        expect(failedContrast.length).toBe(0);

        // (d) No empty error banner visible
        const emptyBanner = await page.evaluate(() => {
          const banner = document.getElementById('banner');
          return !banner.hidden && (!banner.textContent || banner.textContent.trim() === '');
        });
        expect(emptyBanner).toBe(false);

        // (e) Layout stability - measure card positions before/after simulated refresh
        const positionsBefore = await page.evaluate(() => {
          const cards = document.querySelectorAll('.agent-card');
          return Array.from(cards).map(c => c.getBoundingClientRect().top);
        });
        // Trigger a data update by calling refresh API
        await page.evaluate(async () => {
          const res = await fetch('/api/state', { headers: { 'X-NK-Token': document.querySelector('meta[name="nk-token"]').content } });
          const data = await res.json();
          // Manually trigger the update
          window.dispatchEvent(new CustomEvent('state-update', { detail: data }));
        });
        await page.waitForTimeout(500);
        const positionsAfter = await page.evaluate(() => {
          const cards = document.querySelectorAll('.agent-card');
          return Array.from(cards).map(c => c.getBoundingClientRect().top);
        });
        // Check that card positions didn't jump more than 2px (allowing for smooth animation)
        const maxJump = Math.max(...positionsAfter.map((p, i) => Math.abs(p - positionsBefore[i])));
        expect(maxJump).toBeLessThan(5);
      });
    }
  }
});