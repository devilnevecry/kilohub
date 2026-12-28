/* Kilohub UI */
(() => {
  'use strict';
  const TOKEN = (document.querySelector('meta[name="nk-token"]') || {}).content || '';
  const $ = (s, r) => (r || document).querySelector(s);
  const $$ = (s, r) => Array.from((r || document).querySelectorAll(s));
  // Filled from the first /api/state snapshot: the installer decides how
  // many accounts exist (1..9). Empty until then, so nothing is hard-coded.
  let ACCOUNTS = [];

  const state = {
    snap: null,
    agents: [],
    tasks: [],
    queue: [],
    catalog: null,
    mcp: null,
    features: {},
    selected: new Set(),
    filter: 'all',
    drawer: null,
    live: {},
    events: [],
    lastStatus: {},
    theme: localStorage.getItem('nk-theme') || (window.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark'),
    sse: null,
    renderPending: false,
    outputPending: false,
    modalAccounts: new Set(),
    mcpAgent: '',
    mcpAccounts: new Set(),
    asciiEnabled: localStorage.getItem('nk-ascii') !== 'off',
  };

/* ---------- helpers ---------- */
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const basename = (p) => String(p || '').replace(/[\\/]+$/, '').split(/[\\/]/).pop() || '—';
  const shortModel = (m) => String(m || '').replace(/^kilo\//, '').replace(/^[^/]+\//, '');
  const fmtTime = (ts) => ts ? new Date(ts).toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit' }) : '—';
  const fmtDateTime = (ts) => ts ? new Date(ts).toLocaleString('en-US', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }) : '—';
  const fmtClock = (ts) => ts ? new Date(ts).toLocaleString('en-US', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }) : '—';
  const fmtDur = (ms) => {
    if (!ms || ms < 0) return '—';
    const s = Math.round(ms / 1000);
    if (s < 60) return s + ' s';
    const m = Math.round(s / 60);
    if (m < 60) return m + ' min';
    return (m / 60).toFixed(1).replace('.0', '') + ' h';
  };
  const fmtNum = (n) => Number(n || 0).toLocaleString('en-US');
  const pct = (a) => Math.max(0, Math.min(100, Number((a && a.quota && a.quota.pct) || 0)));

  // Compare source strings, not serialized DOM: transitions change inline styles.
  const rendered = new WeakMap();
  function keyedUpdate(container, items, renderItem, keyFn) {
    const previous = new Map(Array.from(container.children, n => [n.dataset.key, n]));
    items.forEach((item, index) => {
      const key = keyFn(item);
      const html = renderItem(item);
      let node = previous.get(key);
      previous.delete(key);
      if (rendered.get(node) !== html) {
        const template = document.createElement('template');
        template.innerHTML = html;
        const replacement = template.content.firstElementChild;
        const focused = node?.contains(document.activeElement);
        const button = focused ? Array.from(node.querySelectorAll('button')).indexOf(document.activeElement) : -1;
        node?.replaceWith(replacement);
        node = replacement;
        rendered.set(node, html);
        if (focused) (node.querySelectorAll('button')[button] || node).focus({ preventScroll: true });
      }
      const current = container.children[index];
      if (current !== node) container.insertBefore(node, current || null);
    });
    for (const node of previous.values()) node.remove();
  }

  // ASCII tracery: a deterministic, low-cost gothic window network.
  // Only redraw on resize/theme change. No background animation or web fonts.
  function drawLandscape() {
    const canvas = $('#asciiCanvas');
    const ctx = state.asciiCtx;
    if (!state.asciiEnabled || !ctx || !canvas.clientWidth) return;
    const w = canvas.clientWidth, h = canvas.clientHeight;
    const scale = Math.min(window.devicePixelRatio || 1, 1.5, 2400 / w);
    canvas.width = Math.round(w * scale);
    canvas.height = Math.round(h * scale);
    ctx.setTransform(scale,0,0,scale,0,0);
    const dark = state.theme === 'dark';
    const inks = dark ? ['#54414d','#835767','#a97988','#b997a3'] : ['#b2a0a4','#9b7f87','#8e626f','#74465a'];
    const cell = Math.max(8, Math.min(13, w / 135));
    const cols = Math.floor(w/cell), rows = Math.floor(h/cell);
    if (cols < 20 || rows < 8) return;
    ctx.font = (cell * .96) + 'px ' + getComputedStyle(document.documentElement).getPropertyValue('--font-mono');
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    let seed = 41;
    const rand = () => (seed = seed * 16807 % 2147483647) / 2147483647;
    // Pointed arches of different heights, plus a rose-window / hub motif.
    const arch = (u,v,cx,cy,rx,ry) => {
      const x = Math.abs((u-cx)/rx), y = (v-cy)/ry;
      if (y < -1) return 10;
      if (y < 0) return Math.abs(x - (1 - Math.pow(-y,1.65)));
      return y <= .8 ? Math.abs(x-1) : 10;
    };
    for (let r=0;r<rows;r++) for (let c=0;c<cols;c++) {
      const u=(c+.5)/cols,v=(r+.5)/rows;
      const center=Math.abs(u-.5);
      let value=0, glyph='.';
      // Outer ribs and smaller flanking windows.
      for (const [cx,cy,rx,ry] of [[.12,.62,.115,.63],[.28,.81,.095,.42],[.5,.86,.13,.54],[.72,.81,.095,.42],[.88,.62,.115,.63]]) {
        const d=arch(u,v,cx,cy,rx,ry);
        if (d < .055) { value=Math.max(value,3); glyph=u<cx?'/':'\\'; }
        else if (d < .105) { value=Math.max(value,1); glyph=':'; }
      }
      const x=(u-.5)*w/(h||1), y=(v-.69);
      const radius=Math.hypot(x,y), angle=Math.atan2(y,x);
      if (Math.abs(radius-.265)<cell/h*.48 || Math.abs(radius-.178)<cell/h*.42) { value=3; glyph='+'; }
      if (radius<.21 && radius>.03 && Math.abs(Math.sin(angle*6))<.10) { value=2; glyph=':'; }
      if (radius<.04) { value=4; glyph='*'; }
      // Sparse mathematical grid / constellation, subdued in the reading area.
      if (!value && rand() < .07 * (center>.28?1:.45)) { value=1; glyph=['.','.',':','+'][Math.floor(rand()*4)]; }
      if (!value) continue;
      const fade=Math.min(1,Math.max(.18,v*1.25));
      ctx.globalAlpha=fade * (center<.24?.67:.9);
      ctx.fillStyle=inks[Math.min(3,value-1)];
      ctx.fillText(glyph,(c+.5)*cell,(r+.5)*cell);
    }
    ctx.globalAlpha=1;
  }

  function asciiInit() {
    const canvas = $('#asciiCanvas');
    if (state.asciiInited) return;
    state.asciiInited = true;
    state.asciiCtx = canvas.getContext('2d');
    canvas.hidden = !state.asciiEnabled;
    new ResizeObserver(drawLandscape).observe(canvas);
  }

  function asciiToggle(on) {
    state.asciiEnabled = on;
    localStorage.setItem('nk-ascii', on ? 'on' : 'off');
    $('#asciiCanvas').hidden = !on;
    drawLandscape();
  }

  function toast(message, kind) {
    const root = $('#toasts');
    const el = document.createElement('div');
    el.className = 'toast ' + (kind === 'bad' ? 'error' : kind || '');
    el.innerHTML = '<span class="icon">' + (kind === 'bad' ? ICON_X : kind === 'warn' ? ICON_WARN : ICON_INFO) + '</span><span class="msg">' + esc(message) + '</span>';
    root.appendChild(el);
    setTimeout(() => { el.style.opacity = '0'; el.style.transform = 'translateX(12px)'; }, 4200);
    setTimeout(() => el.remove(), 4700);
  }

  function addEvent(kind, text) {
    state.events.push({ at: Date.now(), kind, text: String(text || '') });
    if (state.events.length > 300) state.events = state.events.slice(-200);
    scheduleRender();
  }

  async function api(pathname, opts) {
    const o = opts || {};
    const res = await fetch(pathname, {
      method: o.method || 'GET',
      headers: { 'X-NK-Token': TOKEN, 'Content-Type': 'application/json' },
      body: o.body ? JSON.stringify(o.body) : undefined,
      signal: AbortSignal.timeout(o.timeout || 120000)
    });
    const text = await res.text();
    let data;
    try { data = JSON.parse(text); } catch { data = { error: text.slice(0, 400) }; }
    if (!res.ok || data.ok === false) throw new Error(data.error || ('HTTP ' + res.status));
    return data;
  }

  function setBanner(text, kind) {
    const b = $('#banner');
    if (!text) { b.hidden = true; b.textContent = ''; b.className = 'banner'; return; }
    b.hidden = false;
    b.className = 'banner ' + (kind || 'info');
    b.innerHTML = '';
    const icon = document.createElement('span');
    icon.className = 'banner-icon';
    icon.innerHTML = kind === 'error' ? ICON_X : kind === 'warn' ? ICON_WARN : ICON_INFO;
    const txt = document.createElement('span');
    txt.className = 'banner-text';
    txt.textContent = text;
    b.append(icon, txt);
    if (kind === 'error' || kind === 'warn') {
      const retry = document.createElement('button');
      retry.className = 'btn small banner-action';
      retry.textContent = 'Retry';
      retry.onclick = () => refresh();
      b.append(retry);
    }
  }

  function themeApply(t) {
    state.theme = t === 'light' ? 'light' : 'dark';
    document.documentElement.dataset.theme = state.theme;
    drawLandscape();
    localStorage.setItem('nk-theme', state.theme);
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.content = state.theme === 'light' ? '#f5f0ed' : '#151117';
  }

  function statusOf(a) {
    if (a.quota && a.quota.limited) return 'limit';
    if (a.status === 'working') return 'working';
    if (a.status === 'error') return 'error';
    if (state.tasks.some(t => t.account === a.id && t.status === 'queued')) return 'queued';
    return 'idle';
  }
  const STATUS_TEXT = { idle: 'idle', working: 'running', error: 'failed', limit: 'limited', queued: 'queued', skipped: 'skipped' };
  const FREE_OVERLOAD_TEXT = 'This free model is busy. Try again later or switch models';
  const isFreeOverload = (err) => /rate.?limit(?:ed)?\s+upstream|temporarily rate.limited|particle\s*ai.*rate|free\s+model.*(rate|overload|busy)/i.test(String(err || ''));
  const STATUS_ICON = {
    idle: '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true"><circle cx="8" cy="8" r="6" stroke="currentColor" stroke-width="1.5"/></svg>',
    working: '<svg class="spin" width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M8 1.5a6.5 6.5 0 1 0 6.5 6.5" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>',
    error: '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true"><circle cx="8" cy="8" r="6.2" stroke="currentColor" stroke-width="1.5"/><path d="M5.4 5.4l5.2 5.2M10.6 5.4L5.4 10.6" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>',
    done: '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true"><circle cx="8" cy="8" r="6.2" stroke="currentColor" stroke-width="1.5"/><path d="M4.8 8.2l2.2 2.2 4.2-4.4" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/></svg>',
    cancelled: '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true"><circle cx="8" cy="8" r="6.2" stroke="currentColor" stroke-width="1.5"/><path d="M5.4 5.4l5.2 5.2M10.6 5.4L5.4 10.6" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>',
    limit: '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true"><rect x="1.8" y="1.8" width="12.4" height="12.4" rx="2" stroke="currentColor" stroke-width="1.5"/><path d="M4.4 8h7.2" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>',
    queued: '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true"><circle cx="8" cy="8" r="6.2" stroke="currentColor" stroke-width="1.5"/><path d="M8 4.4V8l2.6 1.7" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>'
  };
  STATUS_ICON.running = STATUS_ICON.working;
  STATUS_ICON.skipped = STATUS_ICON.limit;

  const svgIcon = (inner, size) => '<svg width="' + (size || 24) + '" height="' + (size || 24) + '" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + inner + '</svg>';
  const ICON_X = svgIcon('<path d="M18 6 6 18"/><path d="m6 6 12 12"/>', 18);
  const ICON_X_SM = svgIcon('<path d="M18 6 6 18"/><path d="m6 6 12 12"/>', 14);
  const ICON_WARN = svgIcon('<path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3Z"/><path d="M12 9v4"/><path d="M12 17h.01"/>', 18);
  const ICON_INFO = svgIcon('<circle cx="12" cy="12" r="10"/><path d="M12 16v-4"/><path d="M12 8h.01"/>', 18);
  const EMPTY_AGENTS = svgIcon('<circle cx="12" cy="12" r="9" stroke-dasharray="3 3"/>', 36);
  const EMPTY_QUEUE = svgIcon('<path d="M22 12h-6l-2 3h-4l-2-3H2"/><path d="M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z"/>', 36);
  const EMPTY_TASKS = svgIcon('<rect x="8" y="2" width="8" height="4" rx="1"/><path d="M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2"/><path d="M12 11h4"/><path d="M12 16h4"/><path d="M8 11h.01"/><path d="M8 16h.01"/>', 36);
  const EMPTY_EVENTS = svgIcon('<path d="M22 12h-4l-3 9L9 3l-3 9H2"/>', 36);

  function authOf(a) {
    const au = (a && a.auth) || {};
    if (au.needLogin === true || (au.present === false && !au.ok)) {
      return { kind: 'bad', text: 'sign in required', title: au.error || 'No valid token in this profile', needLogin: true };
    }
    if (au.ok === true) {
      const limited = au.code === 'RATE_LIMIT';
      return { kind: 'ok', text: limited ? 'signed in · limited' : 'signed in', title: au.note || (au.mode === 'fake' ? 'Simulated authentication' : 'Verified with a minimal request') };
    }
    if (au.mode === 'local' && au.present) return { kind:'warn', text:'token present', title:au.note || 'Click Verify to check the account' };
    if (au.error) {
      return { kind: 'warn', text: 'unverified', title: au.error };
    }
    return { kind: 'muted', text: 'checking', title: 'Authentication in progress' };
  }

  function tgHtml(cfg) {
    cfg = cfg || {};
    const events = cfg.events || {};
    const tokens = cfg.botTokens || {};
    const tgAccounts = ACCOUNTS.slice();
    const eventLabels = {
      task_done: 'Task completed',
      task_error: 'Task failed',
      task_need_input: 'Input needed',
      quota_exhausted: 'Quota exhausted',
      orchestrator_stopped: 'Orchestrator stopped'
    };
    const eventChecks = Object.keys(eventLabels).map(k => `
      <label class="check"><input type="checkbox" data-tgevent="${k}" ${events[k] !== false ? 'checked' : ''}> <span>${eventLabels[k]}</span></label>
    `).join('');
    const tokenFields = tgAccounts.map(acc => `
      <label class="field"><span>${acc}</span><input type="password" data-tgtoken="${acc}" value="${tokens[acc] ? '••••••••' : ''}" placeholder="Bot token (blank keeps current)"></label>
    `).join('');
    const accountOptions = '<option value="">All accounts (in sequence)</option>' +
      tgAccounts.map(acc => `<option value="${acc}">${acc}</option>`).join('');
    const st = cfg.lastStatus || null;
    const statusText = st ? (st.ok ? 'Last sent: ok' : 'Last delivery failed (' + esc(st.error || '?') + ')') : 'No messages sent';
    const statusClass = st ? (st.ok ? 'chip ok' : 'chip bad') : 'chip';
    return `<div class="form-grid">
      <label class="check full"><input type="checkbox" id="tgEnabled" ${cfg.enabled ? 'checked' : ''}> <span>Enable notifications</span></label>
      <label class="field full"><span>Chat ID</span><input id="tgChatId" value="${cfg.chatIdSet ? '••••••••' : ''}" placeholder="Numeric chat ID; negative for groups"></label>
      <label class="field full"><span>Primary bot token (optional for per-account notices)</span><input autocomplete="new-password" type="password" id="tgPrimary" value="${cfg.primaryTokenSet ? '••••••••' : ''}" placeholder="Paste BotFather token"></label>
      <label class="field full"><span>Telegram admin user ID (commands only)</span><input id="tgAdmin" value="${cfg.adminIdSet ? '••••••••' : ''}" placeholder="Your numeric Telegram user ID"></label>
      <label class="check full"><input type="checkbox" id="tgDetails" ${cfg.includeDetails ? 'checked' : ''}> <span>Include error/input details in messages (may reveal project information)</span></label>
      <label class="check full"><input type="checkbox" id="tgCommands" ${cfg.commandsEnabled ? 'checked' : ''}> <span>Enable bot commands for this chat and admin only</span></label>
      <p class="hint full">Group commands: /status, /agents, /help. Private chats also support /task and a separate /confirm. Bots do not read arbitrary chat messages or start tasks without confirmation. ${cfg.commandStatus ? (cfg.commandStatus.ok ? 'Commands online.' : 'Commands paused: ' + esc(cfg.commandStatus.error || 'unknown error')) : ''}</p>
      <div class="full"><span class="${statusClass}" id="tgStatus">${statusText}</span> <span class="hint">Grouping window: ${cfg.debounceMs || 30000} ms</span></div>
      <div class="section-label">Account bot tokens</div>
      ${tokenFields}
      <div class="hint">Create a bot in BotFather, press Start in a private chat or add it to a group, then use its numeric chat ID. Leave masked or blank fields unchanged. Enable only if you own the destination; defaults send task IDs and statuses, not prompts.</div>
      <div class="section-label">Send test</div>
      <label class="field"><span>Account</span><select id="tgTestAccount">${accountOptions}</select></label>
      <div class="section-label">Activity</div>
      ${eventChecks}
      <div class="hint">${tgAccounts.some(a => tokens[a]) ? 'Tokens configured' : 'No tokens configured. Import from kilo-hub or enter manually'}</div>
    </div>`;
  }

  function authLineHtml(a) {
    const au = authOf(a);
    return `<div class="auth-line">
      <span class="auth-badge ${au.kind}" title="${esc(au.title)}"><span class="auth-dot"></span>${esc(au.text)}</span>
      ${au.needLogin ? `<button class="btn tinted small" data-login="${esc(a.id)}">Sign in</button>` : ''}
      <button class="btn tinted small" data-auth-check="${esc(a.id)}" title="Send a minimal request to ai-gateway">Verify</button>
    </div>`;
  }

  async function doLogin(id) {
    try {
      const r = await api('/api/agents/' + encodeURIComponent(id) + '/login', { method: 'POST', body: {} });
      toast(r.spawned === false ? 'Sign-in script ready: ' + r.script : 'Sign-in window opened: ' + id, 'ok');
      addEvent('info', 'Sign in to ' + id + ' in the terminal');
    } catch (e) { toast(e.message, 'bad'); }
  }

  async function doAuthCheck(id) {
    const a = state.agents.find(x => x.id === id);
    if (a) { a.auth = { ...(a.auth || {}), checking: true }; scheduleRender(); }
    try {
      const r = await api('/api/auth?refresh=1&agent=' + encodeURIComponent(id), { timeout: 90000 });
      const au = (r.auth && r.auth[id]) || {};
      if (a) a.auth = { ...(a.auth || {}), ...au, checking: false };
      toast(`${id}: ` + (au.ok ? 'verified' + (au.note ? ' — ' + au.note : '') : au.needLogin ? 'sign in required' : 'verification failed — ' + (au.error || '')), au.ok ? 'ok' : au.needLogin ? 'warn' : 'bad');
      addEvent(au.ok ? 'ok' : 'warn', `${id}: authentication: ${au.ok ? 'ok' : au.needLogin ? 'sign in required' : 'unverified'}`);
      await refresh();
    } catch (e) { toast(e.message, 'bad'); if (a) { a.auth = { ...(a.auth || {}), checking: false }; scheduleRender(); } }
  }

  /* ---------- rendering ---------- */
  function scheduleRender() {
    if (state.renderPending) return;
    state.renderPending = true;
    requestAnimationFrame(() => {
      state.renderPending = false;
      renderAll();
    });
  }

  function renderAll() {
    renderAgents();
    renderQueue();
    renderTasks();
    renderEvents();
    renderHealth();
    if (state.drawer) renderDrawer();
  }

  function renderHealth() {
    const s = state.snap;
    const line = $('#serverLine');
    if (!s) {
      line.className = 'server-line offline'; line.innerHTML = '<span class="dot"></span> server unreachable';
      return;
    }
    line.className = 'server-line online';
    line.innerHTML = '<span class="dot"></span> ' + (s.server.kilo.fake ? 'Simulation mode' : s.server.kilo.found ? 'Connected' : 'Kilo CLI not found');
    line.title = s.server.url + ' · PID ' + s.server.pid;
    $('#footerKilo').textContent = s.server.kilo.found ? 'Kilo ' + (s.server.kilo.version || '?') + (s.server.kilo.fake ? ' (fake)' : '') : 'Kilo not found';
    $('#footerPort').textContent = 'port: ' + s.server.port;
    if (!s.server.kilo.found) setBanner('Kilo CLI is missing. Run npm install -g @kilocode/cli in the Kilohub folder, then restart the dashboard.', 'warn');
    else if (!s.server.kilo.fake && state.agents.every(a => authOf(a).needLogin)) setBanner('Open Accounts below and sign in to a profile before running your first task.', 'warn');
    else if (s.models.error) setBanner('Models: ' + s.models.error, 'warn');
    else setBanner('');
    const working = state.agents.filter(a => statusOf(a) === 'working').length;
    const limited = state.agents.filter(a => statusOf(a) === 'limit').length;
    const tasksWord = state.tasks.length === 1 ? 'task' : 'tasks';
    const activeCount = state.tasks.filter(t => ['queued', 'running'].includes(t.status)).length;
    $('#agentsSummary').textContent = `${state.agents.length} profiles · running ${working} · limited ${limited} · total ${state.tasks.length} ${tasksWord}`;
    $('#tasksSummary').textContent = `${state.tasks.length} ${tasksWord} · active ${activeCount}`;
    $('#stopAll').disabled = !activeCount;
    // Update filter counters from same array as task list
    const allCount = state.tasks.length;

    const doneCount = state.tasks.filter(t => t.status === 'done').length;
    const errorCount = state.tasks.filter(t => t.status === 'error' || t.status === 'cancelled').length;
    $('#filterAll').textContent = allCount;
    $('#filterActive').textContent = activeCount;
    $('#filterDone').textContent = doneCount;
    $('#filterError').textContent = errorCount;
  }

  function renderAgents() {
    const grid = $('#agentGrid');
    if (!state.agents.length) {
      grid.innerHTML = '<div class="empty"><div class="empty-ico">' + EMPTY_AGENTS + '</div>Loading accounts…</div>';
      return;
    }
    const renderAgent = (a, _updating) => {
      const st = statusOf(a);
      const q = a.quota || {};
      const p = pct(a);
      const queued = state.tasks.filter(t => t.account === a.id && t.status === 'queued').length;
      const last = a.lastTaskId ? state.tasks.find(t => t.id === a.lastTaskId) : null;
      const modelId = a.model || '';
      // Strip :free suffix from model name for display
      const modelShort = modelId ? shortModel(modelId.replace(/:free$/, '')) : 'profile default';
      // Find model in catalog to check free status
      const modelInfo = modelId && state.catalog && state.catalog.models ? state.catalog.models.find(m => m.cli === modelId) : null;
      const isFree = modelInfo ? modelInfo.free : false;
      return `<article class="agent-card status-${st}" data-agent="${esc(a.id)}" data-key="${esc(a.id)}" tabindex="0" title="Open settings for ${esc(a.id)}">
        <div class="agent-top">
          <div class="avatar">${esc(a.id.replace('account', 'A'))}</div>
          <div class="agent-id">
            <h3>${esc(a.name || a.id)}</h3>
            <div class="agent-state"><span class="status-dot ${st}"></span>${STATUS_TEXT[st]}${st === 'working' && last ? ' · ' + esc(last.id) : ''}</div>
          </div>
          <button class="agent-more" data-agent-menu="${esc(a.id)}" title="Settings" aria-label="Settings">⋯</button>
        </div>
        <div class="agent-model">
          <span class="chip accent">${esc(a.role || 'code')}</span>
          <span class="model-name" title="${esc(modelId ? modelId.replace(/:free$/, '') : 'default model')}"><b>${esc(modelShort)}</b>${a.variant ? ' · ' + esc(a.variant) : ''}</span>
          ${isFree ? '<span class="chip free">free</span>' : ''}
        </div>
        ${authLineHtml(a)}
        ${st === 'error' ? `<div class="agent-error" title="Failure reason: ${esc(a.lastError || a.error || 'Unknown error')}"><span class="error-ico">${STATUS_ICON.error}</span><span class="error-text">${esc(a.lastError || a.error || 'Unknown error')}</span></div>` : ''}
        <div class="quota">
          <div class="quota-top"><span>Quota</span><strong>${q.used == null ? '—' : fmtNum(q.used) + ' / ' + fmtNum(q.limit)}</strong></div>
          <div class="quota-bar"><i class="quota-fill ${p >= 90 ? 'bad' : p >= 70 ? 'warn' : 'ok'}" style="width:${p}%" data-fill-pct="${p}"></i></div>
          <div class="quota-foot">${q.remaining != null ? '<span>Remaining ' + fmtNum(q.remaining) + '</span>' : ''}${q.offset ? '<span>offset ' + (q.offset > 0 ? '+' : '') + q.offset + '</span>' : ''}<span>resets ${esc(fmtClock(q.resetAt))}</span></div>
        </div>
        <div class="agent-meta">
          <span title="${esc(a.project || '')}"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/></svg> ${esc(basename(a.project))}</span>
          ${(a.mcpSelected || []).length ? `<span class="mcp-meta" title="Connected ${(a.mcpSelected || []).length} MCP server${(a.mcpSelected || []).length === 1 ? '' : 's'}: ${esc((a.mcpSelected || []).join(', '))}"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M12 2a2 2 0 0 1 2 2v16a2 2 0 0 1-2 2"/><path d="M2 12h20"/></svg> MCP ${(a.mcpSelected || []).length}</span>` : ''}
          ${queued ? `<span class="chip amber">queued ${queued}</span>` : ''}
          ${q.limited ? `<span class="chip red">limit</span>` : ''}
        </div>
        <div class="agent-foot">
          <button class="btn ghost" data-tui="${esc(a.id)}" title="Open TUI in a terminal">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="1" y="1" width="22" height="22" rx="2"/><path d="M1 16h22"/></svg>
            <span>Terminal</span>
          </button>
          <button class="btn ghost" data-task-agent="${esc(a.id)}" title="Select this account">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M9 11l3 3L22 4"/><path d="M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h7"/></svg>
            <span>New task</span>
          </button>
          <button class="btn ghost" data-agent-menu="${esc(a.id)}" title="Model and project, MCP">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1 0 2.83 2 2 0 0 1-2.83 0l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-2 2 2 2 0 0 1-2-2v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83 0 2 2 0 0 1 0-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1-2-2 2 2 0 0 1 2-2h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 0-2.83 2 2 0 0 1 2.83 0l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 2-2 2 2 0 0 1 2 2v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 0 2 2 0 0 1 0 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 2 2 2 2 0 0 1-2 2h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg>
            <span>Configure</span>
          </button>
        </div>
      </article>`;
    };
    keyedUpdate(grid, state.agents, renderAgent, a => a.id);
    state.agents.forEach(a => {
      const q = a.quota || {};
      const card = grid.querySelector(`[data-key="${esc(a.id)}"]`);
      if (card) {
        const fill = card.querySelector('.quota-fill[data-fill-pct]');
        if (fill && q.used != null) {
          const p = Math.max(0, Math.min(100, Math.round((q.used || 0) / (q.limit || 1) * 100)));
          fill.style.width = p + '%';
          fill.dataset.fillPct = p;
          fill.className = 'quota-fill ' + (p >= 90 ? 'bad' : p >= 70 ? 'warn' : 'ok');
        }
      }
    });
  }

  function renderQueue() {
    const list = $('#queueList');
    const active = state.tasks.filter(t => ['queued', 'running'].includes(t.status)).sort((a, b) => a.createdAt - b.createdAt);
    $('#queueCount').textContent = String(active.length);
    if (!active.length) {
      list.innerHTML = '<div class="empty"><div class="empty-ico">' + EMPTY_QUEUE + '</div>No tasks waiting.</div>';
      return;
    }
    const renderItem = (t, _updating) => `<div class="queue-item" data-key="${esc(t.id)}">
      <span class="qid">${esc(t.id)}</span>
      <span class="qtitle" title="${esc(t.title || t.prompt)}"><span class="qacc">${esc(t.account)}</span> · ${esc(t.title || t.prompt)}</span>
      <button data-cancel="${esc(t.id)}" title="Cancel" aria-label="Cancel task">${ICON_X_SM}</button>
    </div>`;
    keyedUpdate(list, active, renderItem, t => t.id);
  }

  function taskMatches(t) {
    if (state.filter === 'all') return true;
    if (state.filter === 'active') return ['queued', 'running'].includes(t.status);
    if (state.filter === 'done') return t.status === 'done';
    if (state.filter === 'error') return t.status === 'error' || t.status === 'cancelled';
    return true;
  }

  function renderTasks() {
    const list = $('#taskList');
    const tasks = state.tasks.filter(taskMatches).slice(0, 60);
    if (!tasks.length) {
      list.innerHTML = `<div class="empty"><div class="empty-ico">${EMPTY_TASKS}</div>${state.filter === 'all' ? 'No runs yet. Start a task above to see its progress here.' : 'No tasks match this filter.'}</div>`;
      return;
    }
    const renderItem = (t, _updating) => {
      const st = t.status === 'running' ? 'running' : t.status;
      const model = t.model ? shortModel(t.model.replace(/:free$/, '')) : 'profile default';
      const dur = t.durationMs ? fmtDur(t.durationMs) : (t.startedAt ? fmtDur(Date.now() - t.startedAt) : '—');
      return `<div class="task-row" data-key="${esc(t.id)}" data-open="${esc(t.id)}" tabindex="0">
        <div class="task-ico ${esc(st)}">${STATUS_ICON[st] || STATUS_ICON.done}</div>
        <div class="task-main">
          <div class="task-title" title="${esc(t.prompt)}">${esc(t.title || t.prompt)}</div>
          ${st === 'error' && isFreeOverload(t.error) ? `<div class="task-overload" title="${esc(t.error)}">${FREE_OVERLOAD_TEXT}</div>` : ''}
          <div class="task-sub">
            <span class="who">${esc(t.accountRemoved ? t.formerAccount+' (removed)' : t.account)}</span>
            <span>${esc(t.role || 'code')}</span>
            <span>${esc(model)}${t.variant ? ' · ' + esc(t.variant) : ''}</span>
            ${t.worktree ? '<span class="chip">worktree</span>' : ''}
            ${t.overlaps && t.overlaps.length ? '<span class="chip amber">overlap</span>' : ''}
            ${t.source === 'orchestrator' ? '<span class="chip accent">orchestrator</span>' : ''}
          </div>
        </div>
        <div class="task-side">
          <span class="task-time">${esc(dur)} · ${esc(fmtTime(t.endedAt || t.startedAt || t.createdAt))}</span>
          <span class="status-pill ${esc(st)}">${esc(st === 'running' ? 'running' : st === 'queued' ? 'queued' : st === 'done' ? 'done' : st === 'cancelled' ? 'cancelled' : st === 'skipped' ? 'skipped' : 'failed')}</span>
          <div class="task-actions" data-task-actions="${esc(t.id)}">
            ${t.checkpointStep ? `<span class="chip" title="Checkpoint at step ${t.checkpointStep}">${t.retryCount ? '⟳' + t.retryCount : ''} step ${t.checkpointStep}</span>` : ''}
            ${st === 'error' ? `<button class="btn plain small" data-task-action="retry-step" data-task-id="${esc(t.id)}" title="Retry from checkpoint">Retry step</button><button class="btn plain small" data-task-action="continue-from" data-task-id="${esc(t.id)}" title="Continue from here">Continue</button>` : ''}
            ${['running', 'queued'].includes(st) ? `<button class="btn plain small" data-task-action="stop" data-task-id="${esc(t.id)}" title="Stop task">Stop</button>` : ''}
          </div>
        </div>
      </div>`;
    };
    keyedUpdate(list, tasks, renderItem, t => t.id);
  }

  function renderEvents() {
    const log = $('#eventLog');
    const nearBottom = log.scrollHeight - log.scrollTop - log.clientHeight < 40;
    const list = state.events.slice(-140);
    if (!list.length) {
      log.innerHTML = '<div class="empty"><div class="empty-ico">' + EMPTY_EVENTS + '</div>New activity will appear here.</div>';
      return;
    }
    const renderItem = (e, _updating) => {
      const kind = e.kind || 'info';
      return `<div class="event-row ${esc(kind)}" data-key="${e.at}"><span class="et">${esc(fmtTime(e.at))}</span><span class="ek ${esc(kind)}"></span><span class="ev" title="${esc(e.text)}">${esc(e.text)}</span></div>`;
    };
    keyedUpdate(log, list, renderItem, e => String(e.at));
    if (nearBottom) log.scrollTop = log.scrollHeight;
  }

  /* ---------- composer ---------- */
  function renderTargets() {
    const root = $('#targets');
    if (!root) return;
    const focused = document.activeElement.dataset.target;
    const html = ACCOUNTS.map(a => `<button type="button" class="seg ${state.selected.has(a) ? 'active' : ''}" data-target="${a}" title="${esc(state.agents.find(x => x.id === a)?.name || a)}" aria-pressed="${state.selected.has(a)}">${a.replace('account', 'A')}</button>`).join('');
    if (rendered.get(root) !== html) {
      root.innerHTML = html;
      rendered.set(root, html);
      if (focused) root.querySelector('[data-target="' + focused + '"]')?.focus({ preventScroll: true });
    }
    const hint = $('#targetHint');
    if (hint) hint.textContent = state.selected.size ? state.selected.size + ' of ' + ACCOUNTS.length : 'none';
  }

  function renderComposerMeta() {
    renderTargets();
    const projects = Array.from(new Set(state.agents.map(a => a.project).filter(Boolean)));
    $('#projectList').innerHTML = projects.map(p => `<option value="${esc(p)}"></option>`).join('');
    const orch = $('#orchestrator');
    const previous = orch.value;
    orch.innerHTML = ACCOUNTS.map(a => `<option value="${a}">${a}</option>`).join('');
    if (ACCOUNTS.includes(previous)) orch.value = previous;
    const ms = $('#model');
    const current = ms.value;
    if (!ms.dataset.built) {
      ms.dataset.built = '1';
      ms.innerHTML = '<option value="">Profile default</option>';
      fillModelSelect();
    } else if (current) {
      ms.value = current;
    }
    // Preserve user's toggle state across re-renders (never reset on render).
    const orchestrate = $('#orchestrate').checked;
    $('#worktree').setAttribute('aria-checked', $('#worktree').checked ? 'true' : 'false');
    $('#orchestrate').setAttribute('aria-checked', orchestrate ? 'true' : 'false');
    $('#role').disabled = orchestrate;
    $('.targets-field').hidden = orchestrate;
    $('#orchestrator').hidden = !orchestrate;
    $('#composerNote').textContent = orchestrate
    ? 'The orchestrator delegates work to accounts using the built-in hub MCP tools.'
    : 'Each selected account receives this task. Use separate worktrees for parallel runs in the same repository.';
  }

  function fillModelSelect() {
    const ms = $('#model');
    if (!ms) return;
    const cat = state.catalog;
    if (!cat || !cat.models) return;
    const free = cat.models.filter(m => m.free);
    const opt = (m) => `<option value="${esc(m.cli)}">${esc(m.name)}${m.train ? ' · train' : ''}${m.variants.length ? ' · ' + esc(m.variants.join('/')) : ''}</option>`;
    ms.innerHTML = '<option value="">Profile default</option>' +
      (free.length ? '<optgroup label="Free">' + free.map(opt).join('') + '</optgroup>' : '');
  }

  async function submitTask() {
    if ($('#submit').disabled) return;
    const prompt = $('#prompt').value.trim();
    if (!prompt) { toast('Describe the task first', 'warn'); $('#prompt').focus(); return; }
    const orchestrate = $('#orchestrate').checked;
    if (orchestrate && ACCOUNTS.length < 2) return toast('Add a second account before delegating tasks.', 'warn');
    if (!state.snap?.server.kilo.found) return toast('Install Kilo CLI and restart Kilohub first.', 'warn');
    const body = {
      prompt,
      role: $('#role').value,
      model: $('#model').value || null,
      project: $('#project').value.trim() || null,
      worktree: $('#worktree').checked, allowReassign: $('#allowReassign')?.checked === true
    };
    if (orchestrate) {
      body.mode = 'orchestrator';
      body.orchestrator = $('#orchestrator').value || undefined;
    } else {
      if (!state.selected.size) { toast('Select at least one account', 'warn'); return; }
      body.accounts = Array.from(state.selected);
    }
    const recipients = body.accounts || [body.orchestrator];
    if (!state.snap.server.kilo.fake && recipients.some(id => state.agents.find(a => a.id === id)?.auth?.present === false)) {
      if (!confirm('A selected profile has no Kilo sign-in. Continue using its own provider configuration?')) return;
    }
    if (body.accounts?.length > 1 && !body.worktree && !confirm('Run on multiple accounts without Git isolation? Changes in shared folders may conflict.')) return;
    const btn = $('#submit');
    btn.disabled = true;
    btn.textContent = 'Starting…';
    try {
      const r = await api('/api/tasks', { method: 'POST', body });
      $('#prompt').value = '';
      window.location.hash = 'history';
      toast(orchestrate ? 'Sent to orchestrator' : 'Tasks created: ' + r.tasks.length, 'ok');
      addEvent('ok', 'start: ' + r.tasks.map(t => t.id + '/' + t.account).join(', '));
      await refresh();
    } catch (e) {
      toast(e.message, 'bad');
    } finally {
      btn.disabled = false;
      btn.textContent = 'Run task';
    }
  }

  /* ---------- snapshot / SSE ---------- */
  function syncAccounts(ids) {
    if (!ids.length) return;
    const changed = ids.length !== ACCOUNTS.length || ids.some((id, i) => id !== ACCOUNTS[i]);
    if (!changed) return;
    const prev = ACCOUNTS;
    ACCOUNTS = ids.slice();
    const keep = (set) => new Set(ACCOUNTS.filter(a => prev.indexOf(a) === -1 || (set && set.has(a))));
    // Never include additional accounts in a submission without explicit selection.
    state.selected = new Set(prev.length ? [] : [ACCOUNTS[0]]);
    state.modalAccounts = keep(state.modalAccounts);
    state.mcpAccounts = keep(state.mcpAccounts);
    if (!ACCOUNTS.includes(state.mcpAgent)) state.mcpAgent = ACCOUNTS[0] || '';
  }

  function applySnapshot(s) {
    if (!state.snap) $('#worktree').checked = s.settings.autoWorktree !== false;
    state.snap = s;
    state.agents = s.agents || [];
    syncAccounts(state.agents.map(a => a.id).filter(Boolean));
    state.tasks = s.tasks || [];
    state.queue = s.queue || [];
    state.features = s.features || {};
    if (s.models) state.snap.models = s.models;
    for (const a of state.agents) {
      const prev = state.lastStatus[a.id];
      if (prev && prev !== a.status) addEvent(a.status === 'error' ? 'error' : 'info', a.id + ': ' + (STATUS_TEXT[a.status] || a.status));
      state.lastStatus[a.id] = a.status;
    }
    renderComposerMeta();
    renderAll();
    if (!state.catalog) loadCatalog().catch(() => {});
  }

  async function refresh() {
    if (state.refreshing) return state.snap;
    state.refreshing = true;
    state.inFlightTasks = new Map();
    try {
      const s = await api('/api/state');
      applySnapshot(s);
      // Changes delivered over SSE during the request supersede its snapshot.
      if (state.inFlightTasks.size) {
        state.inFlightTasks.forEach(upsertTask);
        scheduleRender();
      }
      state.refreshError = null;
      return s;
    } catch (e) {
      state.refreshError = e.message;
      // stale-while-revalidate: keep showing stale data, only show error in banner
      if (!state.snap) setBanner('Could not refresh: ' + e.message, 'error');
      else setBanner('Refresh failed: ' + e.message + ' — showing saved data', 'warn');
      throw e;
    } finally {
      state.inFlightTasks = null;
      state.refreshing = false;
    }
  }

  function connectSSE() {
    if (state.sse) try { state.sse.close(); } catch {}
    const es = new EventSource('/api/events?token=' + encodeURIComponent(TOKEN));
    state.sse = es;
    es.onopen = () => { renderHealth(); };
    es.onerror = () => {
      const line = $('#serverLine');
      if (line) { line.className = 'server-line offline'; line.innerHTML = '<span class="dot"></span> offline — reconnecting…'; }
    };
    es.onmessage = (e) => {
      let ev;
      try { ev = JSON.parse(e.data); } catch { return; }
      handleEvent(ev);
    };
  }

  function upsertTask(t) {
    const i = state.tasks.findIndex(x => x.id === t.id);
    if (i === -1) state.tasks.unshift(t);
    else state.tasks[i] = { ...state.tasks[i], ...t };
    state.tasks.sort((a, b) => b.createdAt - a.createdAt);
    if (state.tasks.length > 200) state.tasks = state.tasks.slice(0, 200);
  }

  function upsertAgent(a) {
    const i = state.agents.findIndex(x => x.id === a.id);
    if (i === -1) state.agents.push(a);
    else state.agents[i] = { ...state.agents[i], ...a };
  }

  function handleEvent(ev) {
    const t = ev.type;
    const d = ev.data;
    if (t === 'hello') return;
    if (t === 'snapshot') { applySnapshot(d); return; }
    if (t === 'agent') { upsertAgent(d); scheduleRender(); return; }
    if (t === 'agents') {
      if (d.length !== ACCOUNTS.length) {
        state.selected.clear();
        renderTargets();
        refresh().catch(() => {});
      } else {
        d.forEach(upsertAgent);
        scheduleRender();
      }
      return;
    }
    if (t === 'task') {
      const prev = state.tasks.find(x => x.id === d.id);
      state.inFlightTasks?.set(d.id, d);
      upsertTask(d);
      if (!prev || prev.status !== d.status) {
        if (state.drawer?.id === d.id && d.endedAt) loadDrawer(d.id).catch(e => toast(e.message, 'bad'));
        const kind = d.status === 'error' ? 'error' : d.status === 'done' ? 'ok' : 'info';
        addEvent(kind, d.id + ' · ' + d.account + ': ' + d.status + (d.error ? ' — ' + d.error : ''));
      }
      scheduleRender();
      return;
    }
    if (t === 'queue') { state.queue = d; scheduleRender(); return; }
    if (t === 'quota') {
      const a = state.agents.find(x => x.id === d.agent);
      if (a) { a.quota = { ...a.quota, ...d }; scheduleRender(); }
      return;
    }
    if (t === 'quota-warning') {
      toast(`${d.agent}: used ${d.level}% quota (${d.used}/${d.limit})`, 'warn');
      addEvent('warn', `${d.agent}: ${d.level}% quota`);
      return;
    }
    if (t === 'quota-limit') {
      toast(`${d.agent}: limit reached. Moving queued tasks.`, 'bad');
      addEvent('error', `${d.agent}: limit until ${fmtClock(d.until)}`);
      return;
    }
    if (t === 'queue-move') {
      toast(`New task ${d.taskId}: ${d.from} → ${d.to}`, 'warn');
      addEvent('warn', `transfer ${d.taskId}: ${d.from} → ${d.to}`);
      return;
    }
    if (t === 'task-output') {
      const id = d.taskId;
      const add = (d.kind === 'text' ? '' : '[' + d.kind + '] ') + (d.text || '');
      // Retain only recent streams. Older output is available via task details.
      const streams = Object.keys(state.live);
      if (!(id in state.live) && streams.length >= 12) {
        delete state.live[streams.find(key => key !== state.drawer?.id)];
      }
      state.live[id] = ((state.live[id] || '') + add + (d.kind === 'text' ? '' : '\n')).slice(-220000);
      if (state.drawer && state.drawer.id === id) scheduleDrawerOutput();
      if (['tool', 'error', 'meta', 'stderr'].includes(d.kind)) addEvent(d.kind === 'error' ? 'error' : d.kind === 'tool' ? 'tool' : 'info', id + ': ' + String(d.text).split('\n')[0].slice(0, 180));
      return;
    }
    if (t === 'task-step' || t === 'task-tool') {
      const task = state.tasks.find(x => x.id === d.taskId);
      if (task) {
        if (t === 'task-step') { task.steps = (task.steps || 0) + 1; task.tokens = (task.tokens || 0) + (Number(d.tokens && (d.tokens.total || d.tokens.input + d.tokens.output)) || 0); }
        else { task.tool = d.tool; task.toolStatus = d.status; }
        scheduleRender();
      }
      return;
    }
    if (t === 'mcp-verify') {
      toast(`MCP ${d.id}/${d.agent}: ${d.ok ? 'ok, tools ' + d.toolCount : 'failed: ' + (d.error || '')}`, d.ok ? 'ok' : 'bad');
      if (state.modalKind === 'mcp') refreshMcpModal().catch(() => {});
      return;
    }
    if (t === 'overlap') {
      toast(`Files overlap in ${d.taskId}: ` + (d.overlaps || []).map(o => o.task).join(', '), 'warn');
      addEvent('warn', 'file overlap: ' + d.taskId);
      return;
    }
    if (t === 'auth') {
      for (const [aid, info] of Object.entries(d || {})) {
        const a = state.agents.find(x => x.id === aid);
        if (a) a.auth = { ...(a.auth || {}), ...info };
      }
      scheduleRender();
      return;
    }
    if (t === 'models') { state.catalog=d; if(state.snap) state.snap.models=d; renderComposerMeta(); scheduleRender(); return; }
    if (t === 'settings') { if (d.theme) themeApply(d.theme); return; }
  }

  /* ---------- drawer ---------- */
  function openDrawer(id) {
    if (state.drawerCloseTimer) { clearTimeout(state.drawerCloseTimer); state.drawerCloseTimer = null; }
    state.drawer = { id, tab: 'output', detail: null, diff: null, log: null };
    state.drawerTrigger = document.activeElement;
    $('#app').inert = true;
    $('#drawer').inert = false;
    $('#drawer').hidden = false;
    $('#drawerClose').focus();
    $('#drawerBackdrop').hidden = false;
    requestAnimationFrame(() => {
      $('#drawer').classList.add('open');
      $('#drawerBackdrop').classList.add('show');
    });
    renderDrawer();
    loadDrawer(id).catch(e => toast(e.message, 'bad'));
  }

  function closeDrawer() {
    const d = $('#drawer');
    $('#app').inert = false;
    d.inert = true;
    state.drawerTrigger?.focus({ preventScroll: true });
    d.classList.remove('open');
    $('#drawerBackdrop').classList.remove('show');
    state.drawerCloseTimer = setTimeout(() => {
      if (!state.drawer) { d.hidden = true; $('#drawerBackdrop').hidden = true; }
      state.drawerCloseTimer = null;
    }, 240);
    state.drawer = null;
  }

  async function loadDrawer(id) {
    const [detail, log] = await Promise.all([
      api('/api/tasks/' + encodeURIComponent(id)),
      api('/api/tasks/' + encodeURIComponent(id) + '/log').catch(() => ({ log: '' }))
    ]);
    if (!state.drawer || state.drawer.id !== id) return;
    state.drawer.detail = detail;
    state.drawer.log = log.log || '';
    if (detail.task.output && !state.live[id]) state.live[id] = detail.task.output;
    upsertTask(detail.task);
    renderDrawer();
  }

  function scheduleDrawerOutput() {
    if (state.outputPending) return;
    state.outputPending = true;
    requestAnimationFrame(() => {
      state.outputPending = false;
      if (state.drawer && state.drawer.tab === 'output') renderDrawerOutput();
    });
  }

  function renderDrawerOutput() {
    const pre = $('#drawerOutput');
    if (!pre || !state.drawer) return;
    const text = state.live[state.drawer.id] || (state.drawer.detail && state.drawer.detail.task && state.drawer.detail.task.output) || 'Waiting for output…';
    const nearBottom = pre.scrollHeight - pre.scrollTop - pre.clientHeight < 60;
    pre.textContent = text;
    if (nearBottom) pre.scrollTop = pre.scrollHeight;
  }

  function renderDrawer() {
    const d = state.drawer;
    if (!d) return;
    const task = state.tasks.find(t => t.id === d.id) || d.detail?.task;
    if (!task) {
      $('#drawerTitle').textContent = d.id;
      $('#drawerStatus').textContent = 'task not found';
      $('#drawerStatus').className = 'status-pill';
      $('#drawerSub').textContent = '—';
      $('#drawerMeta').innerHTML = '';
      $('#drawerActions').innerHTML = '<button class="btn ghost" data-daction="close">Close</button>';
      return;
    }
    const st = task.status;
    $('#drawerStatus').className = 'status-pill ' + esc(st);
    $('#drawerStatus').textContent = st === 'running' ? 'running' : st === 'queued' ? 'queued' : st === 'done' ? 'done' : st === 'cancelled' ? 'cancelled' : 'failed';
    $('#drawerTitle').textContent = task.title || task.prompt || task.id;
    $('#drawerSub').textContent = `${task.id} · ${task.account} · ${fmtDateTime(task.createdAt)}` + (task.endedAt ? ' · ' + fmtDur(task.durationMs) : '');
    const git = d.detail && d.detail.git;
    $('#drawerMeta').innerHTML = [
      ['role', task.role || 'code'],
      ['model', (task.model || 'profile default').replace(/^kilo\//, '') + (task.variant ? ' · ' + task.variant : '')],
      ['project', task.project],
      ['worktree', task.worktree ? (task.branch || 'yes') : 'no'],
      ['steps', String(task.steps || 0)],
      ['checkpoint', String(task.checkpointStep || 0) + (task.retryCount ? ' · retry ' + task.retryCount : '')],
      ['tokens', fmtNum(task.tokens || 0)],
      ['session', task.sessionID || '—'],
      ['pid', task.pid || '—']
    ].map(([k, v]) => `<span class="meta-chip">${esc(k)} <b>${esc(v)}</b></span>`).join('') +
      (task.error ? `<span class="meta-chip" style="color:var(--red)">failed <b>${esc(task.error)}</b></span>` : '') +
      (task.error && isFreeOverload(task.error) ? `<span class="meta-chip" style="color:var(--amber)">${FREE_OVERLOAD_TEXT}</span>` : '') +
      (git && git.overlaps && git.overlaps.length ? `<span class="meta-chip" style="color:var(--amber)">overlap <b>${git.overlaps.map(o => o.task).join(', ')}</b></span>` : '');
    const canCancel = ['queued', 'running'].includes(st);
    const canRetry = ['done', 'error', 'cancelled'].includes(st);
    const canErrorActions = st === 'error';
    const canGit = !task.discardedAt && task.worktree && task.worktreeDir && ['done', 'error'].includes(st);
    $('#drawerActions').innerHTML = [
      canErrorActions ? `<button class="btn" data-daction="retry-step">Retry step</button><button class="btn" data-daction="continue-from">Continue from here</button><button class="btn" data-daction="skip-step">Skip step</button><button class="btn" data-daction="change-model-retry">Switch model and retry</button>` : '',
      canRetry ? `<button class="btn" data-daction="retry">Retry task</button>` : '',
      canGit ? `<button class="btn ok" data-daction="merge">Merge</button><button class="btn" data-daction="rebase">Rebase</button><button class="btn danger" data-daction="discard">Discard</button>` : '',
      canCancel ? `<button class="btn danger" data-daction="stop">Stop task</button>` : '',
      `<button class="btn ghost" data-daction="tui">Terminal ${esc(task.account)}</button>`,
      `<button class="btn ghost" data-daction="copy">Copy output</button>`,
      `<span style="flex:1"></span><button class="btn ghost" data-daction="close">Close</button>`
    ].join('');
    $$('.tab').forEach(x => x.classList.toggle('active', x.dataset.tab === d.tab));
    $('#drawerOutput').hidden = d.tab !== 'output';
    $('#drawerDiff').hidden = d.tab !== 'diff';
    $('#drawerLog').hidden = d.tab !== 'log';
    if (d.tab === 'output') renderDrawerOutput();
    if (d.tab === 'log') $('#drawerLog').textContent = d.log || 'Log is empty.';
    if (d.tab === 'diff') renderDiff();
  }

  function renderDiff() {
    const d = state.drawer;
    const root = $('#drawerDiff');
    if (!d) return;
    if (!d.diff) {
      root.innerHTML = '<div class="empty">Loading diff…</div>';
      api('/api/tasks/' + encodeURIComponent(d.id) + '/diff').then(r => {
        if (!state.drawer || state.drawer.id !== d.id) return;
        state.drawer.diff = r;
        renderDiff();
      }).catch(e => { root.innerHTML = '<div class="empty">' + esc(e.message) + '</div>'; });
      return;
    }
    const r = d.diff;
    const files = (r.numstat || []).map(f => `<div class="diff-file"><span>${esc(f.file)}</span><span><span class="add">+${f.added}</span> <span class="del">−${f.deleted}</span></span></div>`).join('');
    root.innerHTML = `
      <div class="meta-chip">branch <b>${esc(r.branch || '—')}</b></div>
      <div class="diff-stat">${esc(r.stat || 'No changes.')}</div>
      ${r.overlaps && r.overlaps.length ? `<div class="overlap">Overlapping files: ${esc(r.overlaps.map(o => o.task + ' (' + o.files.join(', ') + ')').join('; '))}</div>` : ''}
      <div class="diff-files">${files || '<div class="empty">No files changed.</div>'}</div>
      ${(r.commits && r.commits.length) ? `<div class="section-label">Commits</div><div class="diff-stat">${esc(r.commits.join('\n'))}</div>` : ''}
      <div class="hint">Folder: ${esc(r.dir || '')}</div>`;
  }

  async function drawerAction(action) {
    const d = state.drawer;
    if (!d) return;
    const task = state.tasks.find(t => t.id === d.id) || (d.detail && d.detail.task);
    if (!task) return;
    try {
      if (action === 'close') return closeDrawer();
      if (action === 'copy') {
        await navigator.clipboard.writeText(state.live[d.id] || task.output || '');
        toast('Output copied', 'ok');
        return;
      }
      if (action === 'tui') {
        const r = await api('/api/agents/' + encodeURIComponent(task.account) + '/tui', { method: 'POST', body: {} });
        toast('TUI opened (' + r.method + ')', 'ok');
        return;
      }
      if (action === 'retry') {
        const r = await api('/api/tasks/' + encodeURIComponent(task.id) + '/retry', { method: 'POST' });
        toast('Task created ' + r.task.id, 'ok');
        closeDrawer();
        openDrawer(r.task.id);
        return;
      }
      if (action === 'retry-step') {
        const r = await api('/api/tasks/' + encodeURIComponent(task.id) + '/retry-step', { method: 'POST' });
        toast('Task created ' + r.task.id, 'ok');
        closeDrawer();
        openDrawer(r.task.id);
        return;
      }
      if (action === 'continue-from') {
        const step = prompt('Which step should resume? (0 = start)', task.checkpointStep || 0);
        if (step === null) return;
        const r = await api('/api/tasks/' + encodeURIComponent(task.id) + '/continue-from', { method: 'POST', body: { step: Number(step) } });
        toast('Task created ' + r.task.id, 'ok');
        closeDrawer();
        openDrawer(r.task.id);
        return;
      }
      if (action === 'skip-step') {
        if (!confirm('Skip the current step and continue?')) return;
        const _r = await api('/api/tasks/' + encodeURIComponent(task.id) + '/skip-step', { method: 'POST' });
        toast('Step skipped', 'warn');
        await refresh();
        await loadDrawer(task.id);
      }
      if (action === 'change-model-retry') {
        const model = prompt('Enter a model (CLI ID, e.g. particle-1:free):', task.model || '');
        if (!model) return;
        const variant = prompt('Reasoning variant (optional):', task.variant || '');
        const r = await api('/api/tasks/' + encodeURIComponent(task.id) + '/change-model-retry', { method: 'POST', body: { model, variant } });
        toast('Task created ' + r.task.id, 'ok');
        closeDrawer();
        openDrawer(r.task.id);
        return;
      }
      if (action === 'stop') {
        if (!confirm('Stop this task ' + task.id + '?')) return;
        const _r = await api('/api/tasks/' + encodeURIComponent(task.id) + '/stop', { method: 'POST' });
        toast('Stop requested', 'warn');
      }
      if (action === 'cancel') {
        if (!confirm('Cancel task ' + task.id + '?')) return;
        await api('/api/tasks/' + encodeURIComponent(task.id) + '/cancel', { method: 'POST' });
        toast('Cancellation requested', 'warn');
      }
      if (action === 'merge') {
        if (!confirm('Merge ' + (task.branch || task.id) + ' into the current project branch?')) return;
        const r = await api('/api/tasks/' + encodeURIComponent(task.id) + '/merge', { method: 'POST', body: {} });
        toast('Merge completed', 'ok');
        state.drawer.diff = null;
        await loadDrawer(task.id);
        return r;
      }
      if (action === 'rebase') {
        if (!confirm('Rebase this worktree onto the current project branch?')) return;
        const r = await api('/api/tasks/' + encodeURIComponent(task.id) + '/rebase', { method: 'POST', body: {} });
        toast('Rebase completed', 'ok');
        state.drawer.diff = null;
        await loadDrawer(task.id);
        return r;
      }
      if (action === 'discard') {
        if (!confirm('Delete worktree and branch ' + (task.branch || task.id) + '? Changes will be lost.')) return;
        await api('/api/tasks/' + encodeURIComponent(task.id) + '/discard', { method: 'POST', body: {} });
        toast('Worktree removed', 'warn');
        state.drawer.diff = null;
        await loadDrawer(task.id);
        return;
      }
      await refresh();
      await loadDrawer(task.id);
    } catch (e) { toast(e.message, 'bad'); }
  }

  /* ---------- modals ---------- */
  function openModal(opts) {
    const root = $('#modalRoot');
    if (root.hidden) state.modalTrigger = document.activeElement;
    $('#app').inert = true;
    $('#drawer').inert = true;
    state.modalKind = opts.kind || '';
    root.innerHTML = `<div role="dialog" aria-modal="true" aria-label="${esc(opts.title)}" class="modal ${opts.size || ''}">
      <div class="modal-head"><div><h2>${esc(opts.title)}</h2>${opts.subtitle ? '<p>' + esc(opts.subtitle) + '</p>' : ''}</div><button class="btn icon" data-modal-close aria-label="Close">${ICON_X}</button></div>
      <div class="modal-body">${opts.body || ''}</div>
      ${opts.foot ? '<div class="modal-foot">' + opts.foot + '</div>' : ''}
    </div>`;
    root.hidden = false;
    document.body.style.overflow = 'hidden';
    root.querySelector('[data-modal-close]').focus();
    if (opts.onMount) opts.onMount(root.querySelector('.modal'));
    return root;
  }

  function closeModal() {
    $('#modalRoot').hidden = true;
    $('#modalRoot').innerHTML = '';
    $('#app').inert = !!state.drawer;
    $('#drawer').inert = false;
    state.modalTrigger?.focus({ preventScroll: true });
    state.modalKind = '';
    document.body.style.overflow = '';
  }

  async function openModelsModal() {
    let cat;
    try { cat = await api('/api/models'); }
    catch (e) { toast(e.message, 'bad'); return; }
    state.catalog = cat;
    fillModelSelect();
    const presetHtml = cat.presets.map(p => `<button class="preset" data-preset="${esc(p.role)}">
      <b>${esc(p.roleName)}</b><span>${esc(p.hint)}</span>
      <code>${esc((p.model || '—').replace(/^kilo\//, ''))}${p.variant ? ' · ' + esc(p.variant) : ''}</code>
      <span>${p.free ? 'free' : 'paid'}${p.train ? ' · may train' : ''}</span>
    </button>`).join('');
    const body = `
      <div class="section-label">Apply role presets to selected accounts</div>
      <div class="preset-grid">${presetHtml || '<div class="empty">Catalog empty</div>'}</div>
      <div class="section-label">Target accounts</div>
      <div class="targets" id="modalAccounts">${ACCOUNTS.map(a => `<button class="seg active" data-macc="${a}">${a.replace('account', 'A')}</button>`).join('')}</div>
      <div class="section-label">Model catalog <span class="hint">${cat.count} · free ${cat.freeCount} · ${esc(fmtDateTime(cat.at))}</span></div>
      <div class="model-toolbar">
        <input type="search" id="modelSearch" placeholder="Search by name or id…" autocomplete="off">
        <label class="check"><input type="checkbox" id="onlyFree" checked> free</label>
        <label class="check"><input type="checkbox" id="onlyTrain"> may train</label>
        <button class="btn small ghost" id="refreshModels">Refresh</button>
      </div>
      <div class="model-list" id="modelList"></div>`;
    openModal({ kind: 'models', title: 'Models', subtitle: cat.error || 'Live catalog ai-gateway + kilo models. Reasoning variants apply with the model.', body, size: 'wide' });
    state.modalAccounts = new Set(ACCOUNTS);
    const draw = () => {
      const q = ($('#modelSearch').value || '').toLowerCase();
      const free = $('#onlyFree').checked;
      const train = $('#onlyTrain').checked;
      const list = cat.models.filter(m => (!free || m.free) && (!train || m.train) && (!q || (m.id + ' ' + m.name).toLowerCase().includes(q)));
      $('#modelList').innerHTML = list.slice(0, 300).map(m => `<div class="model-row">
        <div style="min-width:0"><div class="mname">${esc(m.name)}</div><div class="mid" title="${esc(m.id)}">${esc(m.id)}</div></div>
        <div class="model-tags">
          ${m.free ? '<span class="chip green">free</span>' : '<span class="chip">paid</span>'}
          ${m.train ? '<span class="chip amber" title="This provider may train on prompts">may train</span>' : ''}
          ${m.context ? '<span class="chip">' + Math.round(m.context / 1000) + 'k</span>' : ''}
          ${m.variants.length ? `<select class="compact" data-mvariant="${esc(m.cli)}"><option value="">var: —</option>${m.variants.map(v => `<option value="${esc(v)}">${esc(v)}</option>`).join('')}</select>` : ''}
          <button class="btn small" data-mset="${esc(m.cli)}">Apply</button>
        </div>
      </div>`).join('') || '<div class="empty">No matches.</div>';
    };
    draw();
    $('#modelSearch').addEventListener('input', draw);
    $('#onlyFree').addEventListener('change', draw);
    $('#onlyTrain').addEventListener('change', draw);
    $('#refreshModels').addEventListener('click', async () => {
      try { cat = await api('/api/models?refresh=1'); state.catalog = cat; fillModelSelect(); draw(); toast('Catalog refreshed: ' + cat.count, 'ok'); }
      catch (e) { toast(e.message, 'bad'); }
    });
    $$('#modalAccounts .seg').forEach(btn => btn.addEventListener('click', () => {
      const a = btn.dataset.macc;
      if (state.modalAccounts.has(a)) state.modalAccounts.delete(a); else state.modalAccounts.add(a);
      btn.classList.toggle('active', state.modalAccounts.has(a));
    }));
    $$('[data-preset]').forEach(btn => btn.addEventListener('click', async () => {
      const accounts = Array.from(state.modalAccounts);
      if (!accounts.length) return toast('Select accounts', 'warn');
      try {
        const r = await api('/api/models/apply', { method: 'POST', body: { role: btn.dataset.preset, accounts } });
        toast(`Preset ${r.role}: ${r.model}${r.variant ? ' · ' + r.variant : ''} → ${accounts.join(', ')}`, 'ok');
        await refresh();
      } catch (e) { toast(e.message, 'bad'); }
    }));
    $$('[data-mset]').forEach(btn => btn.addEventListener('click', async () => {
      const accounts = Array.from(state.modalAccounts);
      if (!accounts.length) return toast('Select accounts', 'warn');
      const sel = document.querySelector('[data-mvariant="' + CSS.escape(btn.dataset.mset) + '"]');
      try {
        await api('/api/models/set', { method: 'POST', body: { model: btn.dataset.mset, variant: sel ? sel.value || null : null, accounts } });
        toast('Model applied: ' + accounts.join(', '), 'ok');
        await refresh();
      } catch (e) { toast(e.message, 'bad'); }
    }));
  }

  async function openMcpModal() {
    state.mcpAccounts = new Set(ACCOUNTS);
    state.mcpAgent = state.mcpAgent || 'account1';
    openModal({ kind: 'mcp', title: 'MCP servers', subtitle: 'Updates each profile configuration. Hub always included.', body: '<div id="mcpBody" class="empty">Loading…</div>' });
    await refreshMcpModal();
  }

  async function openStoreModal() {
    state.storeAccounts = new Set(ACCOUNTS);
    state.storeSort = state.storeSort || 'name';
    state.storeSearch = state.storeSearch || '';
    openModal({ kind: 'store', title: 'MCP registry', subtitle: 'Official MCP registry. Install for selected accounts.', body: '<div id="storeBody" class="empty">Loading catalog…</div>' });
    await refreshStoreModal();
  }

  async function refreshStoreModal() {
    if ($('#modalRoot').hidden) return;
    const holder = $('#storeBody');
    if (!holder) return;
    holder.textContent = 'Loading catalog…';
    let data;
    try {
      const params = new URLSearchParams({ sort: state.storeSort, limit: '80' });
      if (state.storeSearch) params.set('search', state.storeSearch);
      data = await api('/api/mcp/store?' + params.toString());
    } catch (e) { holder.textContent = e.message; return; }
    const items = (data.items || []).slice().sort((a, b) => {
      if (state.storeSort === 'newest') return (b.publishedAt || '').localeCompare(a.publishedAt || '');
      if (state.storeSort === 'type') return a.kind.localeCompare(b.kind) || a.name.localeCompare(b.name);
      return a.name.localeCompare(b.name);
    });
    const filtered = state.storeSearch ? items.filter(x => (x.name + ' ' + x.description + ' ' + x.registryId).toLowerCase().includes(state.storeSearch.toLowerCase())) : items;
    const rows = filtered.map(s => `<div class="mcp-row" data-store-row="${esc(s.id)}">
      <div style="min-width:0">
        <div class="mcp-name">${esc(s.name)} <span class="chip">${esc(s.kind)}</span>${s.version ? '<span class="chip">v' + esc(s.version) + '</span>' : ''}</div>
        <div class="mcp-desc">${esc(s.description || '')}</div>
        <div class="mcp-cmd" title="${esc(s.url || [s.command,...(s.args || [])].filter(Boolean).join(' '))}">${esc(s.url || [s.command,...(s.args || [])].filter(Boolean).join(' '))}</div>
      </div>
      <div class="mcp-actions">
        <button class="btn small primary" data-store-install="${esc(s.registryId)}" ${s.setupRequired ? 'disabled title="Requires custom configuration"' : ''}>${s.setupRequired ? 'Configure manually' : 'Add to MCP'}</button>
      </div>
    </div>`).join('');
    holder.className = '';
    holder.innerHTML = `
      <div class="mcp-account" style="gap:8px;flex-wrap:wrap">
        <label class="field" style="flex:1;min-width:200px"><span>Search</span><input id="storeSearch" value="${esc(state.storeSearch)}" placeholder="github, filesystem, fetch…"></label>
        <label class="field"><span>Sort</span><select id="storeSort">
          <option value="name" ${state.storeSort==='name'?'selected':''}>Name</option>
          <option value="newest" ${state.storeSort==='newest'?'selected':''}>Newest</option>
          <option value="type" ${state.storeSort==='type'?'selected':''}>Type</option>
        </select></label>
      </div>
      <div class="section-label">Target accounts</div>
      <div class="targets" id="storeAccounts">${ACCOUNTS.map(a => `<button class="seg ${state.storeAccounts.has(a) ? 'active' : ''}" data-sacc="${a}">${a.replace('account', 'A')}</button>`).join('')}</div>
      <div class="section-label">Catalog (${filtered.length})</div>
      ${data.warning ? '<p class="hint">'+esc(data.warning)+'</p>' : ''}
      <div class="mcp-list">${rows || '<div class="empty">No matches</div>'}</div>
      <div class="hint" style="margin-top:8px">Source: official registry MCP (registry.modelcontextprotocol.io). Installation adds the server to selected profiles.</div>`;
    const searchEl = $('#storeSearch');
    if (searchEl) searchEl.addEventListener('input', (e) => { state.storeSearch = e.target.value; });
    searchEl && searchEl.addEventListener('keydown', (e) => { if (e.key === 'Enter') refreshStoreModal(); });
    const sortEl = $('#storeSort');
    if (sortEl) sortEl.addEventListener('change', (e) => { state.storeSort = e.target.value; refreshStoreModal(); });
    $$('[data-sacc]').forEach(btn => btn.addEventListener('click', () => {
      const a = btn.dataset.sacc;
      if (state.storeAccounts.has(a)) state.storeAccounts.delete(a); else state.storeAccounts.add(a);
      btn.classList.toggle('active', state.storeAccounts.has(a));
    }));
    $$('[data-store-install]').forEach(btn => btn.addEventListener('click', async () => {
      const regId = btn.dataset.storeInstall;
      const server = (data.items || []).find(x => x.registryId === regId);
      const accounts = Array.from(state.storeAccounts);
      if (!accounts.length) return toast('Select accounts', 'warn');
      if (!server) return toast('Server not found', 'bad');
      if (!confirm('Enable '+server.name+' for '+accounts.join(', ')+'? Local MCP commands can run with your OS permissions. Review the package and destination first.')) return;
      btn.disabled = true; btn.textContent = '…';
      try {
        const r = await api('/api/mcp/store/install', { method: 'POST', body: { server, accounts } });
        toast((r.ok ? 'Installed: ' : 'Error: ') + (server.name || server.id) + ' → ' + (r.accounts || []).join(', '), r.ok ? 'ok' : 'bad');
        await refresh();
      } catch (e) { toast(e.message, 'bad'); }
      btn.disabled = false; btn.textContent = 'Install';
    }));
  }

  async function refreshMcpModal() {
    if ($('#modalRoot').hidden) return;
    let data;
    try { data = await api('/api/mcp?agent=' + encodeURIComponent(state.mcpAgent)); }
    catch (e) { const b = $('#mcpBody'); if (b) b.textContent = e.message; return; }
    state.mcp = data;
    const rows = data.servers.map(s => `<div class="mcp-row" data-mcp-row="${esc(s.id)}">
      <input type="checkbox" ${s.selected ? 'checked' : ''} data-mcp-check="${esc(s.id)}" ${s.always ? 'disabled title="Hub required"' : ''}>
      <div style="min-width:0">
        <div class="mcp-name">${esc(s.name)} <span class="chip">${esc(s.id)}</span>${s.builtin ? '<span class="chip">built-in</span>' : '<span class="chip accent">custom</span>'}${s.missing.length ? '<span class="chip red">no: ' + esc(s.missing.join(', ')) + '</span>' : ''}</div>
        <div class="mcp-desc">${esc(s.description)}</div>
        <div class="mcp-cmd" title="${esc([s.command,...(s.args || [])].filter(Boolean).join(' ') || s.url || '')}">${esc([s.command,...(s.args || [])].filter(Boolean).join(' ') || s.url || '')}</div>
        <div class="mcp-result" data-mcp-result="${esc(s.id)}"></div>
      </div>
      <div class="mcp-actions">
        ${s.missing.length ? `<button class="btn small warn" data-mcp-install="${esc(s.id)}">Install</button>` : ''}
        <button class="btn small ghost" data-mcp-verify="${esc(s.id)}">Verify</button>
        ${!s.builtin ? `<button class="btn small danger" data-mcp-remove="${esc(s.id)}">Delete</button>` : ''}
      </div>
    </div>`).join('');
    const body = `
      <div class="mcp-account">
        <span class="hint">Test account:</span>
        <select id="mcpAgent">${ACCOUNTS.map(a => `<option value="${a}" ${a === state.mcpAgent ? 'selected' : ''}>${a}</option>`).join('')}</select>
        <span class="hint">Dependencies: ${Object.entries(data.tools).filter(([, v]) => v).map(([k]) => k).join(', ') || '—'}</span>
      </div>
      <div class="section-label">Servers</div>
      <div class="mcp-list">${rows}</div>
      <div class="section-label">Apply to accounts</div>
      <div class="targets" id="mcpAccounts">${ACCOUNTS.map(a => `<button class="seg ${state.mcpAccounts.has(a) ? 'active' : ''}" data-macc2="${a}">${a.replace('account', 'A')}</button>`).join('')}</div>
      <div style="display:flex;gap:8px;margin-top:10px;align-items:center;flex-wrap:wrap">
        <button class="btn primary" id="mcpApply">Apply selected</button>
        <span class="hint">Hub always enabled. Verification starts the server and requests tools/list.</span>
      </div>
      <div class="section-label">Custom server</div>
      <div class="form-grid">
        <label class="field"><span>ID</span><input id="cmId" placeholder="my-server"></label>
        <label class="field"><span>Name</span><input id="cmName" placeholder="My Server"></label>
        <label class="field full"><span>Command (local)</span><input id="cmCmd" placeholder='["npx","-y","my-mcp-package"]'></label>
        <label class="field full"><span>URL (remote, replaces command)</span><input id="cmUrl" placeholder="https://example.com/mcp"></label>
        <label class="field full"><span>Description</span><input id="cmDesc" placeholder="What does this server do"></label>
        <label class="field full"><span>Environment (JSON)</span><textarea id="cmEnv" rows="2" placeholder='{"API_KEY":"{env:MY_API_KEY}"}'></textarea></label>
        <label class="field full"><span>Remote headers (JSON)</span><textarea id="cmHeaders" rows="2" placeholder='{"Authorization":"Bearer {env:MY_API_KEY}"}'></textarea></label>
        <p class="hint full">Use an environment reference instead of writing a secret into configuration. Only add trusted MCP servers; local commands run with your OS permissions.</p>
      </div>
      <div style="margin-top:8px;display:flex;gap:8px;flex-wrap:wrap">
        <button class="btn" id="cmAdd">Add server</button>
        <button class="btn primary" id="mcpOpenStore">MCP registry</button>
      </div>`;
    const holder = $('#mcpBody');
    if (!holder) return;
    holder.className = '';
    holder.innerHTML = body;
    $('#mcpAgent').addEventListener('change', async (e) => { state.mcpAgent = e.target.value; await refreshMcpModal(); });
    $$('[data-macc2]').forEach(btn => btn.addEventListener('click', () => {
      const a = btn.dataset.macc2;
      if (state.mcpAccounts.has(a)) state.mcpAccounts.delete(a); else state.mcpAccounts.add(a);
      btn.classList.toggle('active', state.mcpAccounts.has(a));
    }));
    $('#mcpApply').addEventListener('click', async () => {
      const ids = $$('[data-mcp-check]').filter(x => x.checked && !x.disabled).map(x => x.dataset.mcpCheck);
      const accounts = Array.from(state.mcpAccounts);
      if (!accounts.length) return toast('Select accounts', 'warn');
      try {
        await api('/api/mcp/apply', { method: 'POST', body: { ids, accounts } });
        toast('MCP applied: ' + accounts.join(', '), 'ok');
        await refresh();
        await refreshMcpModal();
      } catch (e) { toast(e.message, 'bad'); }
    });
    $$('[data-mcp-verify]').forEach(btn => btn.addEventListener('click', async () => {
      const id = btn.dataset.mcpVerify;
      const out = $('[data-mcp-result="' + CSS.escape(id) + '"]');
      btn.disabled = true; btn.textContent = 'Checking…';
      if (out) { out.className = 'mcp-result'; out.textContent = 'Starting server and requesting tools/list…'; }
      try {
        const r = await api('/api/mcp/verify', { method: 'POST', body: { id, agent: state.mcpAgent }, timeout: 180000 });
        const res = r.result;
        if (out) {
          out.className = 'mcp-result ' + (res.ok ? 'ok' : 'bad');
          out.textContent = res.ok
            ? 'ok · tools ' + res.toolCount + (res.tools.length ? ': ' + res.tools.map(t => t.name).join(', ') : '') + (res.kiloState ? ' · kilo: ' + res.kiloState : '')
            : 'failed: ' + (res.error || '') + (res.kiloState ? ' · kilo: ' + res.kiloState : '');
        }
        toast('MCP ' + id + ': ' + (res.ok ? 'ok' : 'failed'), res.ok ? 'ok' : 'bad');
      } catch (e) { if (out) { out.className = 'mcp-result bad'; out.textContent = e.message; } toast(e.message, 'bad'); }
      btn.disabled = false; btn.textContent = 'Verify';
    }));
    $$('[data-mcp-install]').forEach(btn => btn.addEventListener('click', async () => {
      const id = btn.dataset.mcpInstall;
      btn.disabled = true; btn.textContent = 'Installing…';
      try {
        const r = await api('/api/mcp/install', { method: 'POST', body: { id, agent: state.mcpAgent || ACCOUNTS[0] }, timeout: 900000 });
        toast((r.ok ? 'Installed: ' : 'Error: ') + id, r.ok ? 'ok' : 'bad');
        addEvent(r.ok ? 'ok' : 'error', 'MCP install ' + id + ': ' + (r.log || '').split('\n').slice(-2).join(' '));
        await refreshMcpModal();
      } catch (e) { toast(e.message, 'bad'); }
      btn.disabled = false; btn.textContent = 'Install';
    }));
    $$('[data-mcp-remove]').forEach(btn => btn.addEventListener('click', async () => {
      if (!confirm('Remove custom MCP server ' + btn.dataset.mcpRemove + '?')) return;
      try { await api('/api/mcp/custom/' + encodeURIComponent(btn.dataset.mcpRemove), { method: 'DELETE', body: { agent: state.mcpAgent || 'account1' } }); toast('Removed', 'warn'); await refreshMcpModal(); }
      catch (e) { toast(e.message, 'bad'); }
    }));
    $('#cmAdd').addEventListener('click', async () => {
      const body = { id: $('#cmId').value.trim(), name: $('#cmName').value.trim(), command: $('#cmCmd').value.trim(), url: $('#cmUrl').value.trim(), description: $('#cmDesc').value.trim(), agent: state.mcpAgent || 'account1' };
      try {
        if (body.command.startsWith('[')) body.command = JSON.parse(body.command);
        body.environment = JSON.parse($('#cmEnv').value || '{}');
        body.headers = JSON.parse($('#cmHeaders').value || '{}');
        await api('/api/mcp/custom', { method: 'POST', body }); toast('Server added', 'ok'); await refreshMcpModal(); }
      catch (e) { toast(e.message, 'bad'); }
    });
    const openStoreBtn = $('#mcpOpenStore');
    if (openStoreBtn) openStoreBtn.addEventListener('click', () => openStoreModal());
  }

  function openQuotaModal() {
    const cards = state.agents.map(a => {
      const q = a.quota || {};
      return `<div class="quota-card" data-qcard="${esc(a.id)}">
        <h3>${esc(a.id)} <span class="status-pill ${statusOf(a)}">${STATUS_TEXT[statusOf(a)]}</span>
          <span class="hint">${q.used}/${q.limit} · remaining ${q.remaining} · measured ${q.measured} (database ${q.dbCount} + live ${q.liveCount})</span></h3>
        <div class="q-row">
          <label class="field"><span>Limit</span><input type="number" min="1" value="${q.limit || 200}" data-q="limit"></label>
          <label class="field"><span>Reset hour</span><input type="number" min="0" max="23" value="${q.resetHour || 0}" data-q="reset"></label>
          <label class="field"><span>Offset</span><input type="number" value="${q.offset || 0}" data-q="offset"></label>
          <label class="field"><span>Actual remaining</span><input type="number" min="0" placeholder="for calibration" data-q="cal"></label>
        </div>
        <div class="q-actions">
          <button class="btn small" data-qact="set-limit">Set limit</button>
          <button class="btn small" data-qact="set-reset">Set hour</button>
          <button class="btn small" data-qact="set-offset">Set offset</button>
          <button class="btn small ok" data-qact="calibrate">Calibrate</button>
          <button class="btn small" data-qact="adjust" data-delta="-1">−1</button>
          <button class="btn small" data-qact="adjust" data-delta="1">+1</button>
          <button class="btn small warn" data-qact="reset">Reset counter</button>
          <button class="btn small ghost" data-qact="clear">Clear cooldown</button>
        </div>
        <div class="hint" style="margin-top:6px">${q.calibration ? 'Calibration: ' + esc(fmtDateTime(q.calibration.at)) + ' · actual remaining ' + q.calibration.realRemaining : 'No calibration'} · window since ${esc(fmtClock(q.windowStart))}${q.dbError ? ' · database: ' + esc(q.dbError) : ''}</div>
      </div>`;
    }).join('');
    openModal({
      kind: 'quota', title: 'Quotas', size: 'wide',
      subtitle: 'Adjust the daily limit and reset hour for each account. Calibrate against the remaining balance shown by your provider.',
      body: `<div class="quota-grid">${cards}</div>`,
      onMount: (root) => {
        root.addEventListener('click', async (e) => {
          const btn = e.target.closest('[data-qact]');
          if (!btn) return;
          const card = btn.closest('[data-qcard]');
          const agent = card.dataset.qcard;
          const action = btn.dataset.qact;
          if (action === 'reset' && !confirm('Reset the local usage counter for ' + agent + '?')) return;
          const input = card.querySelector('[data-q="' + (action === 'calibrate' ? 'cal' : action.slice(4)) + '"]');
          if (input && (!input.reportValidity() || !input.value.trim())) return input.focus();
          const val = (name) => Number(card.querySelector('[data-q="' + name + '"]').value);
          let value;
          if (action === 'set-limit') value = val('limit');
          else if (action === 'set-reset') value = val('reset');
          else if (action === 'set-offset') value = val('offset');
          else if (action === 'calibrate') {
            const raw = card.querySelector('[data-q="cal"]').value.trim();
            if (raw === '') return toast('Enter the actual balance to calibrate', 'warn');
            value = Number(raw);
          }
          else if (action === 'adjust') value = Number(btn.dataset.delta) || 0;
          btn.disabled = true;
          try {
            await api('/api/quota/' + encodeURIComponent(agent), { method: 'POST', body: { action, value } });
            await refresh();
            closeModal();
            openQuotaModal();
            toast(agent + ': quota updated', 'ok');
          } catch (err) { btn.disabled = false; toast(err.message, 'bad'); }
        });
      }
    });
  }

  function openSettingsModal() {
    const s = state.snap;
    if (!s) return;
    const gt = (s.git && s.git.test && s.git.test.tests) || {};
    const gitRows = ACCOUNTS.map(a => {
      const t = gt[a];
      if (!t) return `<div><span class="hint">${a}: unchecked</span></div>`;
      return `<div class="git-test"><span class="${t.ok ? 'ok' : 'bad'}">${a}: ${t.ok ? 'ok' : 'failed'} · ${esc(t.name || '')} &lt;${esc(t.email || '')}&gt;${t.ok ? '' : ' — ' + esc(t.error || '')}</span></div>`;
    }).join('');
    const authRows = state.agents.map(a => {
      const au = a.auth || {};
      const ml = authOf(a);
      return `<div class="auth-setting"><span class="auth-badge ${ml.kind}" title="${esc(au.error || '')}"><span class="auth-dot"></span>${esc(ml.text)}</span>
        <span class="hint">${esc(a.id)}${au.ok && au.mode === 'inference' ? ' · verified with a live request' : ''}${au.expiresAt ? ' · until ' + esc(fmtDateTime(au.expiresAt)) : ''}</span>
        ${ml.needLogin ? `<button class="link" data-login="${esc(a.id)}">Sign in</button>` : ''}
        <button class="link" data-auth-check="${esc(a.id)}">Verify</button></div>`;
    }).join('');
    openModal({
      kind: 'settings', title: 'Settings', subtitle: 'Listening only on 127.0.0.1. Secrets are hidden.',
      body: `
        <div class="form-grid">
          <label class="field"><span>Theme</span><select id="setTheme"><option value="dark" ${state.theme === 'dark' ? 'selected' : ''}>Dark</option><option value="light" ${state.theme === 'light' ? 'selected' : ''}>Light</option></select></label>
          <label class="field"><span>Task timeout (minutes)</span><input type="number" id="setTimeout" min="1" max="600" value="${esc(s.settings.taskTimeoutMin || 45)}"></label>
          <label class="check full"><input type="checkbox" id="setWorktree" ${s.settings.autoWorktree !== false ? 'checked' : ''}> <span>Automatically create worktree</span></label>
          <label class="check full"><input type="checkbox" id="setAscii" ${state.asciiEnabled ? 'checked' : ''}> <span>ASCII tracery</span></label>
        </div>
        <div class="section-label">Server</div>
        <dl class="kv">
          <dt>URL</dt><dd>${esc(s.server.url)}</dd>
          <dt>Version / pid</dt><dd>${esc(s.server.version)} / ${s.server.pid}</dd>
          <dt>Data</dt><dd>${esc(s.server.home)}</dd>
          <dt>Kilo</dt><dd>${esc(s.server.kilo.found ? s.server.kilo.path + ' (' + (s.server.kilo.version || '?') + ')' : s.server.kilo.error || 'not found')}</dd>
        </dl>
        <div class="section-label">Diagnostics and repair</div>
        <p class="hint">Checks Node, Kilo CLI, profiles, authentication and shims kilo/kiloN. Repair installation restores configuration, paths in kilo.db and shims; tokens stay unchanged.</p>
        <div style="display:flex;gap:8px;margin-top:8px;flex-wrap:wrap">
          <button class="btn" data-modal="quota">Manage quotas</button>
          <button class="btn" id="setDoctor">Run diagnostics</button>
          <button class="btn" id="setRepair">Repair installation</button>
        </div>
        <div id="doctorOut" class="doctor-list"></div>
        <div class="section-label">Authentication (ai-gateway)</div>
        <p class="hint">Only clicking Verify makes an inference request (max_tokens=1). Total checks: <b>${fmtNum((s.authProbes && s.authProbes.total) || 0)}</b>. Sign in opens <code>kilo auth login</code> in an isolated profile.</p>
        <div class="auth-list">${authRows}</div>
        <div class="section-label">Git profile identity</div>
        <div class="git-test">${gitRows}</div>
        <div class="section-label">Telegram notifications</div>
        <div id="tgSettings"></div>
        <div style="display:flex;gap:8px;margin-top:8px;flex-wrap:wrap">
          <button class="btn" id="tgTest">Send test</button>
          <button class="btn" id="tgTestAll">Test all accounts</button>
          <button class="btn" id="tgSave">Save settings</button>
          <button class="btn" id="tgImport">Import from kilo-hub</button>
          <button class="btn" id="tgPairStart">Pair a chat</button>
          <button class="btn" id="tgPairFind" hidden>Find pairing message</button>
        </div>
        <p class="hint" id="tgPairHint" aria-live="polite"></p>
        <div style="display:flex;gap:8px;margin-top:14px;flex-wrap:wrap">
          <button class="btn" id="setSync">Sync configuration and AGENTS.md</button>
          <button class="btn danger" id="setShutdown">Shut down</button>
        </div>`,
      onMount: async (_root) => {
        $('#setTheme').addEventListener('change', async (e) => {
          themeApply(e.target.value);
          try { await api('/api/settings', { method: 'POST', body: { theme: state.theme } }); } catch {}
        });
        $('#setTimeout').addEventListener('change', async (e) => {
          try { await api('/api/settings', { method: 'POST', body: { taskTimeoutMin: Number(e.target.value) || 45 } }); toast('Timeout saved', 'ok'); } catch (err) { toast(err.message, 'bad'); }
        });
        $('#setWorktree').addEventListener('change', async (e) => {
          try { await api('/api/settings', { method: 'POST', body: { autoWorktree: e.target.checked } }); $('#worktree').checked = e.target.checked; renderComposerMeta(); } catch (err) { toast(err.message, 'bad'); }
        });
        $('#setAscii').addEventListener('change', (e) => {
          asciiToggle(e.target.checked);
        });
        $('#setSync').addEventListener('click', async () => {
          const b = $('#setSync'); b.disabled = true; b.textContent = 'Sync…';
          try {
            const r = await api('/api/sync', { method: 'POST', timeout: 180000 });
            toast('Configuration and AGENTS.md updated', 'ok');
            addEvent('ok', 'sync: ' + r.configs.map(c => c.agent).join(', '));
            await refresh();
          } catch (err) { toast(err.message, 'bad'); }
          b.disabled = false; b.textContent = 'Sync configuration and AGENTS.md';
        });
        const renderDoctor = (d) => {
          const out = $('#doctorOut');
          if (!out || !d) return;
          const rows = (d.checks || []).map(c =>
            `<div class="doctor-row"><span class="lvl ${esc(c.level)}">${c.level === 'ok' ? 'ok' : c.level === 'warn' ? 'warning' : 'failed'}</span><span class="dname">${esc(c.name)}</span><span class="ddetail">${esc(c.detail || '')}</span></div>`
          ).join('');
          out.innerHTML = rows + `<p class="hint">Summary: ${d.bad ? 'critical issues: ' + d.bad : 'no critical issues'} · warnings: ${d.warn || 0} · accounts: ${d.accounts || 0}</p>`;
        };
        const doctorBtnEl = $('#setDoctor');
        if (doctorBtnEl) doctorBtnEl.addEventListener('click', async () => {
          try { const r = await api('/api/doctor'); renderDoctor(r.diagnose); if (r.diagnose && r.diagnose.bad) toast('Diagnostics found critical issues', 'warn'); }
          catch (err) { toast(err.message, 'bad'); }
        });
        const repairBtnEl = $('#setRepair');
        if (repairBtnEl) repairBtnEl.addEventListener('click', async () => {
          repairBtnEl.disabled = true;
          try {
            const r = await api('/api/repair', { method: 'POST', timeout: 120000 });
            renderDoctor(r.diagnose);
            toast(r.diagnose && r.diagnose.bad ? 'Partial repair. Check diagnostics' : 'Installation repaired', r.diagnose && r.diagnose.bad ? 'warn' : 'ok');
            await refresh();
          } catch (err) { toast(err.message, 'bad'); }
          repairBtnEl.disabled = false;
        });
        // Telegram settings: load config and render BEFORE attaching listeners
        // (otherwise #tgEnabled etc. do not exist yet and throw).
        let tgCfg = null;
        async function tgRefresh() {
          try {
            const r = await api('/api/telegram');
            tgCfg = r.config;
            const tgEl = document.getElementById('tgSettings');
            if (tgEl) tgEl.innerHTML = tgHtml(tgCfg);
          } catch (e) {
            const tgEl = document.getElementById('tgSettings');
            if (tgEl) tgEl.innerHTML = '<div class="hint">Could not load Telegram settings: ' + esc(e.message) + '</div>';
          }
        }
        await tgRefresh();
        // Read current form values and send them as one config patch.
        function tgCollect() {
          const chatRaw = ($('#tgChatId') && $('#tgChatId').value || '').trim();
          const patch = { botTokens: {}, enabled: !!$('#tgEnabled')?.checked, commandsEnabled: !!$('#tgCommands')?.checked, includeDetails: !!$('#tgDetails')?.checked };
          for (const [key,id] of [['botToken','tgPrimary'],['adminId','tgAdmin']]) {
            const raw = $('#' + id)?.value.trim();
            if (raw && raw !== '••••••••') patch[key] = raw;
          }
          if (chatRaw && chatRaw !== '••••••••') patch.chatId = chatRaw;
          document.querySelectorAll('[data-tgtoken]').forEach(el => {
            const val = (el.value || '').trim();
            // Placeholder •••••••• means "keep existing token".
            if (val && val !== '••••••••') patch.botTokens[el.dataset.tgtoken] = val;
          });
          const events = Object.assign({}, (tgCfg && tgCfg.events) || {});
          document.querySelectorAll('[data-tgevent]').forEach(el => {
            events[el.dataset.tgevent] = !!el.checked;
          });
          patch.events = events;
          return patch;
        }
        async function tgSave(showToast) {
          try {
            const patch = tgCollect();
            const r = await api('/api/telegram', { method: 'POST', body: patch });
            tgCfg = r.config;
            $('#tgSettings').innerHTML = tgHtml(tgCfg);
            if (showToast) toast('Settings Telegram saved', 'ok');
            return true;
          } catch (e) { if (showToast) toast(e.message, 'bad'); return false; }
        }
        $('#tgSave').addEventListener('click', () => tgSave(true));
        $('#tgPairStart').addEventListener('click',async()=>{
          try {
            if (!await tgSave(false)) throw new Error('Save a primary bot token first');
            const r=await api('/api/telegram/pair/start',{method:'POST',body:{}});
            $('#tgPairHint').textContent='Send /kilohub_pair '+r.code+' to your bot in the desired chat (in a group, address the bot by username). Then click Find pairing message within five minutes.';
            $('#tgPairFind').hidden=false;
          } catch(e) {toast(e.message,'bad');}
        });
        $('#tgPairFind').addEventListener('click',async()=>{
          try {
            const r=await api('/api/telegram/pair/find',{method:'POST',body:{}});
            if (!r.found) {$('#tgPairHint').textContent+=' Not found yet; send the command and try again.';return;}
            $('#tgChatId').value=r.chatId;$('#tgAdmin').value=r.adminId;
            $('#tgPairHint').textContent='Found '+(r.title||r.chatType)+'. Verify this destination, choose notifications/commands and click Save settings to connect.';
            $('#tgPairFind').hidden=true;
          } catch(e) {toast(e.message,'bad');}
        });
        $("#tgTest").addEventListener('click', async () => {
          const sel = $('#tgTestAccount');
          const account = sel && sel.value ? sel.value : null;
          const b = $('#tgTest'); b.disabled = true; b.textContent = 'Sending…';
          try {
            if (!await tgSave(false)) throw new Error('Save a valid Telegram configuration first');
            const r = await api('/api/telegram/test', { method: 'POST', body: account ? { account } : {} });
            if (r.results) {
              const bad = r.results.filter(x => !x.ok);
              toast(bad.length
                ? 'Failed: ' + bad.map(x => x.account + ' (' + (x.error || '?') + ')').join(', ')
                : 'Test sent from all accounts: ' + r.results.map(x => x.account).join(', '),
                bad.length ? 'bad' : 'ok');
            } else {
              toast(r.ok ? 'Test sent from ' + (account || 'primary bot') : 'Error: ' + (r.error || r.results), r.ok ? 'ok' : 'bad');
            }
            await tgRefresh();
          } catch (e) { toast(e.message, 'bad'); }
          b.disabled = false; b.textContent = 'Send test';
        });
        $("#tgTestAll").addEventListener('click', async () => {
          const b = $('#tgTestAll'); b.disabled = true; b.textContent = 'Sending…';
          try {
            if (!await tgSave(false)) throw new Error('Save a valid Telegram configuration first');
            const r = await api('/api/telegram/test-all', { method: 'POST', body: {} });
            const bad = (r.results || []).filter(x => !x.ok);
            toast(bad.length
              ? 'Failed: ' + bad.map(x => x.account + ' (' + (x.error || '?') + ')').join(', ')
              : 'Test from all accounts: ' + (r.results || []).map(x => x.account).join(', '),
              r.ok ? 'ok' : 'bad');
            await tgRefresh();
          } catch (e) { toast(e.message, 'bad'); }
          b.disabled = false; b.textContent = 'Test all accounts';
        });
        $("#tgImport").addEventListener('click', async () => {
          try {
            const r = await api('/api/telegram/import', { method: 'POST' });
            toast(r.ok
              ? (r.imported ? 'Imported' : 'No changes') + '; token: ' + (r.hasToken ? 'present' : 'no') + ', chat id: ' + (r.hasChatId ? 'present' : 'no')
              : 'Error: ' + (r.error || '?'), r.ok ? 'ok' : 'bad');
            await tgRefresh();
          } catch (e) { toast(e.message, 'bad'); }
        });
        $('#setShutdown').addEventListener('click', async () => {
          if (!confirm('Shut down Kilohub? Running tasks will be interrupted.')) return;
          try { await api('/api/shutdown', { method: 'POST' }); toast('Kilohub stopped', 'warn'); } catch {}
        });
      }
    });
  }

  async function openAgentModal(agentId) {
    const a = state.agents.find(x => x.id === agentId);
    if (!a) return;
    if (!state.catalog) { try { state.catalog = await api('/api/models'); } catch {} }
    const models = (state.catalog && state.catalog.models) || [];
    const freeModels = models.filter(m => m.free);
    const opts = ['<option value="">Profile default</option>'].concat(freeModels.map(m => `<option value="${esc(m.cli)}" ${a.model === m.cli ? 'selected' : ''}>${esc(m.name)}${m.free ? ' · free' : ''}</option>`)).join('');
    const variants = a.model ? (models.find(m => m.cli === a.model) || {}).variants || [] : [];
    // Provider bindings are hidden in 1.0.0 (feature flag off by default).
    const providersOn = !!(state.features && state.features.providers);
    let providerBindings = [];
    let providersList = { providers: [] };
    if (providersOn) {
      try { const r = await api('/api/agents/' + encodeURIComponent(agentId) + '/providers'); providerBindings = r.bindings || []; } catch {}
      providersList = await api('/api/providers').catch(() => ({ providers: [] }));
    }
    const providerOpts = (providersList.providers || []).map(p => `<option value="${esc(p.id)}">${esc(p.name)} (${p.type})</option>`).join('');
    const renderBindings = () => providerBindings.map(b => `
      <div class="provider-binding" data-bid="${esc(b.id)}">
        <span class="provider-info"><b>${esc(providersList.providers.find(p => p.id === b.providerId)?.name || b.providerId)}</b> · ${esc(b.model)} <span class="hint">priority ${b.priority}</span> <span class="chip ${b.keySet ? 'ok' : 'bad'}" title="${b.keySet ? 'Key configured (masked)' : 'No key configured'}">${b.keySet ? '••••••••' : 'no key'}</span> ${b.failedUntil && b.failedUntil > Date.now() ? '<span class="chip amber" title="Temporarily unavailable — using the next provider">fallback</span>' : ''} ${b.enabled ? '<span class="chip ok">on</span>' : '<span class="chip bad">off</span>'}</span>
        <div class="provider-actions">
          <button class="btn ghost small" data-pv="verify" data-bid="${esc(b.id)}">Verify key</button>
          <button class="btn ghost small" data-pv="edit" data-bid="${esc(b.id)}">Edit</button>
          <button class="btn ghost small danger" data-pv="delete" data-bid="${esc(b.id)}">Delete</button>
        </div>
      </div>
    `).join('');
    openModal({
      kind: 'agent', title: 'Account ' + agentId.replace('account', ''), size: 'narrow',
      subtitle: 'Isolated profile: config, data, state, cache inside Kilohub.',
      body: `<div class="form-grid">
        <label class="field full"><span>Account name</span><input id="agName" maxlength="48" value="${esc(a.name || '')}" placeholder="${esc(agentId)}"></label>
        <label class="field"><span>Role</span><select id="agRole">${['code', 'reviewer', 'tester', 'docs', 'architect', 'fast'].map(r => `<option ${a.role === r ? 'selected' : ''}>${r}</option>`).join('')}</select></label>
        <label class="field"><span>Worktree</span><select id="agWt"><option value="1" ${a.worktree !== false ? 'selected' : ''}>enabled</option><option value="0" ${a.worktree === false ? 'selected' : ''}>disabled</option></select></label>
        <label class="field full"><span>Model</span><select id="agModel">${opts}</select></label>
        <label class="field full"><span>Reasoning variant</span><select id="agVariant"><option value="">default</option>${variants.map(v => `<option ${a.variant === v ? 'selected' : ''}>${esc(v)}</option>`).join('')}</select></label>
        <label class="field full"><span>Project (absolute path)</span><input id="agProject" value="${esc(a.project || '')}"></label>
      </div>
      <div class="section-label">Authentication</div>
      ${authLineHtml(a)}
      <div class="section-label">MCP</div>
      <div class="targets">${(a.mcpSelected || []).map(m => `<span class="chip">${esc(m)}</span>`).join('') || '<span class="hint">no</span>'}</div>
      ${providersOn ? `
      <div class="section-label">Providers LLM</div>
      <div class="provider-bindings-list">${providerBindings.length ? renderBindings() : '<div class="hint">No providers yet. Add one below.</div>'}</div>
      <div class="section-label">Link provider to account</div>
      <div class="form-grid">
        <label class="field"><span>Provider</span><select id="pvProvider">${providerOpts}</select></label>
        <label class="field"><span>Model</span><input id="pvModel" placeholder="CLI ID model (e.g., particle-1:free)"></label>
        <label class="field"><span>Priority</span><input type="number" id="pvPriority" value="0" min="-10" max="10"></label>
        <label class="field"><span>API Key</span><div class="key-field"><input type="password" id="pvKey" placeholder="Keys are encrypted and hidden"><button type="button" class="btn ghost small" id="pvKeyToggle" title="Toggle key visibility" aria-label="Show key">${svgIcon('<path d="M2.06 12.35a1 1 0 0 1 0-.7 10.75 10.75 0 0 1 19.88 0 1 1 0 0 1 0 .7 10.75 10.75 0 0 1-19.88 0"/><circle cx="12" cy="12" r="3"/>', 16)}</button></div></label>
        <label class="check full"><input type="checkbox" id="pvEnabled" checked> <span>Enabled</span></label>
      </div>` : ''}
      <div style="display:flex;gap:8px;margin-top:12px;flex-wrap:wrap">
        <button class="btn" id="agTestGit">Verify Git</button>
        <button class="btn ghost" id="agTui">Open TUI</button>
        <button class="btn ghost" id="agMcp">Configure MCP</button>
        ${providersOn ? '<button class="btn" id="pvAdd">Add provider</button>' : ''}
      </div>
      <div class="danger-zone">
        <div class="section-label danger-label">Delete profile</div>
        <p class="hint">Permanently delete the profile ${esc(agentId)} including sign-in data. Later profiles move down one number (e.g., account3 becomes account2).${state.agents.length <= 1 ? ' The last profile cannot be deleted.' : ''}</p>
        <button class="btn danger" id="agDeleteProfile" ${state.agents.length <= 1 ? 'disabled' : ''}>Delete profile ${esc(agentId)}</button>
      </div>`,
      foot: '<button class="btn" data-modal-close>Cancel</button><button class="btn primary" id="agSave">Save</button>',
      onMount: (root) => {
        $('#agModel').addEventListener('change', () => {
          const m = models.find(x => x.cli === $('#agModel').value);
          $('#agVariant').innerHTML = '<option value="">default</option>' + ((m && m.variants) || []).map(v => `<option>${esc(v)}</option>`).join('');
        });
        $('#agSave').addEventListener('click', async () => {
          try {
            await api('/api/agents/' + encodeURIComponent(agentId), { method: 'POST', body: {
              name: $('#agName').value.trim(),
              role: $('#agRole').value,
              model: $('#agModel').value || null,
              variant: $('#agVariant').value || null,
              project: $('#agProject').value.trim() || a.project,
              worktree: $('#agWt').value === '1'
            } });
            toast(agentId + ': saved', 'ok');
            closeModal();
            await refresh();
          } catch (e) { toast(e.message, 'bad'); }
        });
        $('#agTestGit').addEventListener('click', async () => {
          try { const r = await api('/api/agents/' + encodeURIComponent(agentId) + '/test-git', { method: 'POST' }); toast('git: ' + (r.ok ? 'ok · ' + r.name + ' <' + r.email + '>' : 'failed: ' + r.error), r.ok ? 'ok' : 'bad'); }
          catch (e) { toast(e.message, 'bad'); }
        });
        $('#agTui').addEventListener('click', async () => {
          try { const r = await api('/api/agents/' + encodeURIComponent(agentId) + '/tui', { method: 'POST', body: {} }); toast('TUI opened (' + r.method + ')', 'ok'); }
          catch (e) { toast(e.message, 'bad'); }
        });
        $('#agMcp').addEventListener('click', () => { closeModal(); state.mcpAgent = agentId; openMcpModal(); });
        const delProfileBtn = $('#agDeleteProfile');
        if (delProfileBtn) delProfileBtn.addEventListener('click', async () => {
          if (!confirm('Delete profile ' + agentId + ' permanently?\n\nSign-in and profile data will be deleted. Later accounts will be renumbered. This cannot be undone.')) return;
          delProfileBtn.disabled = true;
          try {
            const result = await api('/api/agents/' + encodeURIComponent(agentId), { method: 'DELETE' });
            toast('Profile deleted.' + (result.archive ? ' Project saved to ' + result.archive : ''), 'warn');
            closeModal();
            await refresh();
          } catch (e) { toast(e.message, 'bad'); delProfileBtn.disabled = false; }
        });
        // Providers handlers (only present when the feature flag is on)
        if (providersOn) {
        $('#pvKeyToggle').addEventListener('click', () => {
          const el = $('#pvKey');
          const show = el.type === 'password';
          el.type = show ? 'text' : 'password';
          $('#pvKeyToggle').setAttribute('aria-label', show ? 'Hide key' : 'Show key');
        });
        $('#pvAdd').addEventListener('click', async () => {
          const providerId = $('#pvProvider').value;
          const model = $('#pvModel').value.trim();
          const priority = Number($('#pvPriority').value) || 0;
          const key = $('#pvKey').value;
          const enabled = $('#pvEnabled').checked;
          if (!providerId || !model) return toast('Select a provider and enter a model', 'warn');
          try {
            await api('/api/agents/' + encodeURIComponent(agentId) + '/providers', { method: 'POST', body: { providerId, model, priority, key, enabled } });
            toast('Provider added', 'ok');
            await openAgentModal(agentId);
          } catch (e) { toast(e.message, 'bad'); }
        });
        root.addEventListener('click', async (e) => {
          const btn = e.target.closest('[data-pv]');
          if (!btn) return;
          const bid = btn.dataset.bid;
          const action = btn.dataset.pv;
          if (action === 'verify') {
            try { const r = await api('/api/agents/' + encodeURIComponent(agentId) + '/providers/' + bid + '/verify', { method: 'POST' }); toast(r.ok ? 'Key verified' : 'Error: ' + r.error, r.ok ? 'ok' : 'bad'); } catch (e) { toast(e.message, 'bad'); }
          } else if (action === 'edit') {
            const b = providerBindings.find(x => x.id === bid);
            const model = prompt('Provider model:', b ? b.model : '');
            if (model === null) return;
            const priorityRaw = prompt('Priority (larger = higher):', String(b ? b.priority : 0));
            if (priorityRaw === null) return;
            const newKey = prompt('New API Key (blank keeps current):', '');
            if (newKey === null) return;
            try {
              const patch = { model: model.trim(), priority: Number(priorityRaw) || 0 };
              if (newKey.trim()) patch.key = newKey.trim();
              await api('/api/agents/' + encodeURIComponent(agentId) + '/providers/' + bid, { method: 'PATCH', body: patch });
              toast('Provider updated', 'ok');
              await openAgentModal(agentId);
            } catch (err) { toast(err.message, 'bad'); }
          } else if (action === 'delete') {
            if (!confirm('Remove this provider?')) return;
            try {
              await api('/api/agents/' + encodeURIComponent(agentId) + '/providers/' + bid, { method: 'DELETE' });
              toast('Provider removed', 'warn');
              await openAgentModal(agentId);
            } catch (e) { toast(e.message, 'bad'); }
          }
        });
        }
      }
    });
  }

  function openHelpModal() {
    openModal({
      kind: 'help', title: 'Keyboard shortcuts', size: 'narrow',
      body: `<dl class="kv">
        <dt>n</dt><dd>focus the task field</dd>
        <dt>Ctrl+Enter</dt><dd>run task</dd>
        <dt>1 … ${ACCOUNTS.length}</dt><dd>toggle account</dd>
        <dt>r</dt><dd>refresh state</dd>
        <dt>t</dt><dd>switch theme</dd>
        <dt>?</dt><dd>show shortcuts</dd>
        <dt>Esc</dt><dd>close dialog / drawer</dd>
        <dt>Enter on a card</dt><dd>open account settings</dd>
      </dl>
      <div class="section-label">Run modes</div>
      <p class="hint" style="line-height:1.6">Standard mode creates one task per selected account. In orchestrator mode one account <code>orchestrator</code> delegates subtasks to others via MCP-tools <code>hub_*</code>. Parallel runs in one repository use separate worktree on branches <code>agent/&lt;account&gt;/&lt;task&gt;</code>.</p>`
    });
  }

  /* ---------- bind ---------- */
  function bind() {
    document.addEventListener('click', async (e) => {
      const modalClose = e.target.closest('[data-modal-close]');
      if (modalClose) return closeModal();
      const modalBtn = e.target.closest('[data-modal]');
      if (modalBtn) {
        const kind = modalBtn.dataset.modal;
        if (kind === 'models') return openModelsModal();
        if (kind === 'mcp') return openMcpModal();
        if (kind === 'quota') return openQuotaModal();
        if (kind === 'settings') return openSettingsModal();
        if (kind === 'help') return openHelpModal();
      }
      if (e.target.id === 'modalRoot') return closeModal();
      if (e.target.id === 'drawerBackdrop') return closeDrawer();
      if (e.target.closest('#drawerClose')) return closeDrawer();

      const starter = e.target.closest('[data-starter]');
      if (starter) {
        const prompt = $('#prompt');
        if (prompt.value.trim() && !confirm('Replace the current draft?')) return;
        $('#orchestrate').checked = false;
        renderComposerMeta();
        $('#role').value = starter.dataset.starter;
        prompt.value = starter.title;
        $('#options').hidden = false;
        $('#adjust').setAttribute('aria-expanded', 'true');
        prompt.focus();
        prompt.select();
        return;
      }
      const target = e.target.closest('[data-target]');
      if (target) {
        const a = target.dataset.target;
        if (state.selected.has(a)) state.selected.delete(a); else state.selected.add(a);
        renderTargets();
        return;
      }
      const tAll = e.target.closest('[data-targets]');
      if (tAll) {
        if (tAll.dataset.targets === 'all') state.selected = new Set(ACCOUNTS);
        else state.selected.clear();
        renderTargets();
        return;
      }
      const tui = e.target.closest('[data-tui]');
      if (tui) {
        e.stopPropagation();
        try { const r = await api('/api/agents/' + encodeURIComponent(tui.dataset.tui) + '/tui', { method: 'POST', body: {} }); toast('TUI opened: ' + tui.dataset.tui + ' (' + r.method + ')', 'ok'); }
        catch (err) { toast(err.message, 'bad'); }
        return;
      }
      const taskAgent = e.target.closest('[data-task-agent]');
      if (taskAgent) {
        e.stopPropagation();
        const account = state.agents.find(a => a.id === taskAgent.dataset.taskAgent);
        state.selected = new Set([account.id]);
        $('#orchestrate').checked = false;
        $('#role').value = account.role || 'code';
        $('#worktree').checked = account.worktree !== false && state.snap.settings.autoWorktree !== false;
        $('#model').value = '';
        $('#project').value = '';
        renderComposerMeta();
        window.location.hash = 'new';
        $('#prompt').focus();
        return;
      }
      const loginBtn = e.target.closest('[data-login]');
      if (loginBtn) { e.stopPropagation(); return doLogin(loginBtn.dataset.login); }
      const authCheckBtn = e.target.closest('[data-auth-check]');
      if (authCheckBtn) { e.stopPropagation(); return doAuthCheck(authCheckBtn.dataset.authCheck); }
      const menu = e.target.closest('[data-agent-menu]');
      if (menu) { e.stopPropagation(); return openAgentModal(menu.dataset.agentMenu); }
      const card = e.target.closest('[data-agent]');
      if (card) return openAgentModal(card.dataset.agent);

      const cancel = e.target.closest('[data-cancel]');
      if (cancel) {
        e.stopPropagation();
        try { await api('/api/tasks/' + encodeURIComponent(cancel.dataset.cancel) + '/cancel', { method: 'POST' }); toast('Cancellation requested', 'warn'); await refresh(); }
        catch (err) { toast(err.message, 'bad'); }
        return;
      }
      const taskAction = e.target.closest('[data-task-action]');
      if (taskAction) {
        e.stopPropagation();
        const id = taskAction.dataset.taskId;
        const act = taskAction.dataset.taskAction;
        try {
          let r;
          if (act === 'retry-step') r = await api('/api/tasks/' + encodeURIComponent(id) + '/retry-step', { method: 'POST' });
          else if (act === 'continue-from') r = await api('/api/tasks/' + encodeURIComponent(id) + '/continue-from', { method: 'POST', body: {} });
          else if (act === 'stop') r = await api('/api/tasks/' + encodeURIComponent(id) + '/stop', { method: 'POST' });
          toast(r.ok ? 'Done: ' + r.task.id : 'Error', r.ok ? 'ok' : 'bad');
          await refresh();
        } catch (err) { toast(err.message, 'bad'); }
        return;
      }
      const open = e.target.closest('[data-open]');
      if (open) return openDrawer(open.dataset.open);

      const tab = e.target.closest('.tab');
      if (tab && state.drawer) {
        state.drawer.tab = tab.dataset.tab;
        renderDrawer();
        if (tab.dataset.tab === 'log' && !state.drawer.log) loadDrawer(state.drawer.id).catch(() => {});
        return;
      }
      const dact = e.target.closest('[data-daction]');
      if (dact) return drawerAction(dact.dataset.daction);

        const seg = e.target.closest('#taskFilter .seg');
      if (seg) {
        state.filter = seg.dataset.filter;
        $$('#taskFilter .seg').forEach(x => x.classList.toggle('active', x === seg));
        renderTasks();
        return;
      }
      const action = e.target.closest('[data-action]');
      if (action) {
        if (action.dataset.action === 'refresh') return refresh().then(() => toast('Refreshed', 'ok')).catch(err => toast(err.message, 'bad'));
        if (action.dataset.action === 'sync') {
          action.disabled = true;
          try { const r = await api('/api/sync', { method: 'POST', timeout: 180000 }); toast('Synced: ' + r.configs.map(c => c.agent).join(', '), 'ok'); await refresh(); }
          catch (err) { toast(err.message, 'bad'); }
          action.disabled = false;
          return;
        }
      }
    });

    document.addEventListener('keydown', (e) => {
      const typing = /^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement.tagName);
      if (e.key === 'Escape') {
        if (!$('#modalRoot').hidden) return closeModal();
        if (state.drawer) return closeDrawer();
        return;
      }
      if (e.key === 'Enter' && !typing) {
        const openEl = document.activeElement && document.activeElement.dataset ? document.activeElement : null;
        if (openEl && openEl.dataset.open) { e.preventDefault(); return openDrawer(openEl.dataset.open); }
        if (openEl && openEl.dataset.agent) { e.preventDefault(); return openAgentModal(openEl.dataset.agent); }
      }
      if (!$('#modalRoot').hidden || state.drawer) return;
      if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') { e.preventDefault(); return submitTask(); }
      if (typing || e.altKey || e.metaKey || e.ctrlKey) return;
      if (e.key === 'm') return $('[data-modal="models"]').click();
      if (e.key === 'n') { e.preventDefault(); $('#prompt').focus(); return; }
      if (e.key === 'r') { e.preventDefault(); refresh().catch(() => {}); return; }
      if (e.key === 't') { e.preventDefault(); themeApply(state.theme === 'dark' ? 'light' : 'dark'); return; }
      if (e.key === '?') { e.preventDefault(); return openHelpModal(); }
      if (/^[1-9]$/.test(e.key)) {
        const a = 'account' + e.key;
        if (!ACCOUNTS.includes(a)) return;
        if (state.selected.has(a)) state.selected.delete(a); else state.selected.add(a);
        renderTargets();
      }
    });

    $('#adjust').addEventListener('click', () => {
      const options = $('#options');
      options.hidden = !options.hidden;
      $('#adjust').setAttribute('aria-expanded', String(!options.hidden));
    });
    const updateNav = () => {
      for (const link of $$('.routes a')) {
        if (link.hash === (window.location.hash || '#new')) link.setAttribute('aria-current', 'location');
        else link.removeAttribute('aria-current');
      }
    };
    window.addEventListener('hashchange', updateNav);
    updateNav();
    $('#submit').addEventListener('click', submitTask);

    $('#themeBtn').addEventListener('click', () => themeApply(state.theme === 'dark' ? 'light' : 'dark'));
    $('#orchestrate').addEventListener('change', () => {
    $('#orchestrate').setAttribute('aria-checked', $('#orchestrate').checked ? 'true' : 'false');
    renderComposerMeta();
  });
  $('#worktree').addEventListener('change', () => {
    $('#worktree').setAttribute('aria-checked', $('#worktree').checked ? 'true' : 'false');
  });
    $('#clearEvents').addEventListener('click', () => { state.events = []; renderEvents(); });
    const stopAllEl = document.getElementById('stopAll');
    if (stopAllEl) {
      stopAllEl.addEventListener('click', async () => {
        if (!confirm('Stop running tasks and cancel the entire queue?')) return;
        const b = $('#stopAll');
        if (b) b.disabled = true;
        try {
          const r = await api('/api/tasks/stop-all', { method: 'POST' });
          toast('Tasks stopped: ' + (r.stopped || 0), 'warn');
          await refresh();
        } catch (e) { toast(e.message, 'bad'); }
        finally { renderHealth(); }
      });
    }
    document.addEventListener('visibilitychange', () => { if (!document.hidden) refresh().catch(() => {}); });
  }

  /* ---------- boot ---------- */
  async function loadCatalog() {
    try {
      state.catalog = await api('/api/models');
      fillModelSelect();
    } catch { /* offline */ }
  }

  async function boot() {
    themeApply(state.theme);
    bind();
    asciiInit();
    try {
      await refresh();
    } catch (e) {
      setBanner('Could not load workspace: ' + e.message, 'warn');
      toast(e.message, 'bad');
    }
    connectSSE();

  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})();
