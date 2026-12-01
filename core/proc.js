'use strict';
/* Кроссплатформенное завершение дерева процессов (без нативных зависимостей). */
const { execFileSync } = require('child_process');

function killTree(pid) {
  if (!pid) return;
  try {
    if (process.platform === 'win32') {
      execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', timeout: 10000 });
      return;
    }
    // Detached children form a process group: -pid kills the whole group.
    try { process.kill(-pid, 'SIGKILL'); return; } catch {}
    try { process.kill(pid, 'SIGKILL'); return; } catch {}
    // Fallback: collect descendants via ps, then kill children before parent.
    const out = execFileSync('ps', ['-o', 'pid=,ppid=', '-ax'], { encoding: 'utf8', timeout: 5000 });
    const rows = String(out).trim().split(/\r?\n/).map(l => l.trim().split(/\s+/)).map(([p, pp]) => ({ p: Number(p), pp: Number(pp) }));
    const doomed = new Set([Number(pid)]);
    let changed = true;
    while (changed) {
      changed = false;
      for (const r of rows) if (doomed.has(r.pp) && !doomed.has(r.p)) { doomed.add(r.p); changed = true; }
    }
    for (const p of Array.from(doomed).reverse()) { try { process.kill(p, 'SIGKILL'); } catch {} }
  } catch {}
}

module.exports = { killTree };
