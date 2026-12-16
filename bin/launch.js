#!/usr/bin/env node
'use strict';
/*
 * Kilohub launcher — one entry point for all platforms.
 * - If a panel is already running, opens it and exits (no second instance).
 * - Otherwise starts the server detached and waits for /api/health.
 * - Always opens the browser on the ACTUAL port from data/server.json.
 */
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const DATA = process.env.NK_HOME ? path.join(path.resolve(process.env.NK_HOME), 'data') : path.join(ROOT, 'data');
const SERVER_FILE = path.join(DATA, 'server.json');
const LOG_DIR = path.join(DATA, 'logs');

function readJson(p) { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return null; } }
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

function openBrowser(url) {
  try {
    let cmd, args;
    if (process.platform === 'win32') {
      cmd = process.env.ComSpec || 'cmd.exe';
      args = ['/c', 'start', '""', url];
    } else if (process.platform === 'darwin') {
      cmd = 'open';
      args = [url];
    } else {
      cmd = 'xdg-open';
      args = [url];
    }
    const c = spawn(cmd, args, { detached: true, stdio: 'ignore', windowsHide: true });
    c.on('error', (e) => { log('Не удалось открыть браузер: ' + e.message); });
    c.unref();
    return true;
  } catch (e) {
    log('Не удалось открыть браузер: ' + e.message);
    return false;
  }
}

function log(msg) {
  try {
    fs.mkdirSync(LOG_DIR, { recursive: true });
    fs.appendFileSync(path.join(LOG_DIR, 'launcher.log'),
      '[' + new Date().toISOString() + '] ' + msg + '\n', 'utf8');
  } catch {}
}

async function healthy(url) {
  try {
    const r = await fetch(url + '/api/health', { signal: AbortSignal.timeout(1500) });
    return r.ok;
  } catch { return false; }
}

function wantOpenBrowser() {
  // Tests and automation set NK_OPEN=0 (or pass --no-open): never pop a tab.
  return !process.argv.includes('--no-open') && process.env.NK_OPEN !== '0';
}

async function main() {
  const existing = readJson(SERVER_FILE);
  if (existing && existing.port && existing.url) {
    if (await healthy(existing.url)) {
      console.log('Kilohub уже запущен: ' + existing.url);
      if (wantOpenBrowser()) openBrowser(existing.url);
      return;
    }
    log('Устаревший server.json — запускаю новый процесс');
  }

  if (!fs.existsSync(path.join(ROOT, 'core', 'server.js'))) {
    console.error('Не найден core/server.js. Запускай из папки проекта.');
    process.exitCode = 1;
    return;
  }

  const child = spawn(process.execPath, [path.join(ROOT, 'core', 'server.js')], {
    cwd: ROOT, detached: true, stdio: 'ignore', windowsHide: true,
    env: { ...process.env }
  });
  child.unref();
  log('Запущен сервер pid=' + child.pid);

  // Wait for the real port written by the server (may differ from 4577).
  let url = null;
  const until = Date.now() + 30000;
  while (Date.now() < until) {
    const info = readJson(SERVER_FILE);
    if (info && info.url && await healthy(info.url)) { url = info.url; break; }
    await sleep(300);
  }
  if (!url) {
    console.error('Не удалось запустить Kilohub за 30 с. Подробности: data/logs/');
    process.exitCode = 1;
    return;
  }
  console.log('Kilohub готов: ' + url);
  if (!wantOpenBrowser()) { console.log('Браузер не открыт (NK_OPEN=0): ' + url); return; }
  if (!openBrowser(url)) console.log('Открой вручную: ' + url);
}

main().catch(e => {
  log('launch error: ' + (e && e.stack || e));
  console.error('Ошибка запуска: ' + e.message);
  process.exitCode = 1;
});
