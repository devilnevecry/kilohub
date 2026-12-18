'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawnSync, spawn } = require('node:child_process');
const { once } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');

test('nk manages isolated profiles and preserves unrelated commands', async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kilohub-profile-'));
  const bin = path.join(home, 'bin');
  const env = { ...process.env, NK_HOME: home, NK_CLI_TARGET: bin, NK_NO_PATH_UPDATE: '1',
    NK_FAKE_KILO: '1', NK_FAKE_MODELS: '1', NK_OPEN: '0', NK_PORT: '4693' };
  delete env.NK_ACCOUNTS;
  const run = (...args) => spawnSync(process.execPath, [require.resolve('../bin/nk'), ...args], { env, encoding: 'utf8', timeout: 20000 });
  function good(...args) {
    const r = run(...args);
    assert.equal(r.status, 0, r.stderr);
    return r.stdout;
  }
  const list = () => JSON.parse(good('profile', 'list', '--json'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  fs.mkdirSync(bin);
  const suffix = process.platform === 'win32' ? '.bat' : '';
  const foreign = path.join(bin, 'kilo' + suffix);
  fs.writeFileSync(foreign, 'original');
  good('install', '--accounts', '1', '--skip-kilo', '--yes');
  assert.ok(fs.existsSync(path.join(bin, 'nk' + suffix)));
  good('profile', 'add');
  assert.equal(list().length, 2);
  good('profile', 'login', '2');
  assert.equal(list()[1].authenticated, true);
  const server = spawn(process.execPath, [require.resolve('../core/server')], { env, stdio: 'ignore' });
  const exit = once(server, 'exit');
  try {
    for (let i = 0; i < 100 && !fs.existsSync(path.join(home, 'data', 'server.json')); i++) await delay(100);
    assert.notEqual(run('profile', 'add').status, 0);
    assert.notEqual(run('uninstall', '--purge', '--yes').status, 0);
    good('profile', 'edit', '2', '--name', 'QA', '--role', 'tester', '--model', 'default', '--no-worktree');
    assert.equal(list()[1].role, 'tester');
    assert.notEqual(run('profile', 'rm', '1').status, 0);
    const projects = path.join(home, 'projects');
    for (const id of ['account1', 'account2']) fs.writeFileSync(path.join(projects, id, 'example.txt'), id);
    good('profile', 'rm', '1', '--yes');
    const archived = fs.readdirSync(projects).find(dir => dir.startsWith('saved-account1-'));
    assert.equal(fs.readFileSync(path.join(projects, archived, 'example.txt'), 'utf8'), 'account1');
    assert.equal(fs.readFileSync(path.join(projects, 'account1', 'example.txt'), 'utf8'), 'account2');
    assert.equal(list().length, 1);
    assert.equal(list()[0].name, 'QA');
    assert.equal(list()[0].authenticated, true);
    good('stop');
    assert.ok(!fs.existsSync(path.join(home, 'data', 'server.lock')));
  } finally {
    if (server.exitCode === null) server.kill();
    await exit;
  }
  good('uninstall');
  assert.equal(list()[0].authenticated, true);
  assert.equal(fs.readFileSync(foreign, 'utf8'), 'original');
  assert.ok(!fs.existsSync(path.join(bin, 'nk' + suffix)));
  assert.notEqual(run('uninstall', '--purge').status, 0);
  assert.ok(fs.existsSync(path.join(home, 'profiles')));
  good('uninstall', '--purge', '--yes');
  assert.ok(!fs.existsSync(path.join(home, 'profiles')));
  assert.equal(fs.readFileSync(foreign, 'utf8'), 'original');
});
