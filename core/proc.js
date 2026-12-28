'use strict';
// Cross-platform process tree shutdown.
const { execFileSync, execFile } = require('child_process');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

function killTree(pid) {
  if (!pid) return;
  try {
    if (process.platform === 'win32') {
      execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', timeout: 10000 });
      return;
    }
    // Detached children form a process group: -pid kills the whole group.
    try { process.kill(-pid, 'SIGKILL'); return; } catch {}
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
  } catch { try { process.kill(pid,'SIGKILL'); } catch {} }
}

function pidAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try { process.kill(pid,0); return true; } catch(e) { return e.code === 'EPERM'; }
}

// A PID from disk is not proof of process ownership: OSes reuse PIDs.
// Store only a digest of start identity, never the command line itself.
function processIdentity(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return null;
  try {
    let created;
    if (process.platform==='linux') {
      const stat=fs.readFileSync('/proc/'+pid+'/stat','utf8');
      created=stat.slice(stat.lastIndexOf(')')+2).split(' ')[19];
      const boot=fs.readFileSync('/proc/sys/kernel/random/boot_id','utf8').trim();
      if (!created || !boot) return null;
      created=boot+':'+created;
    } else if (process.platform==='win32') {
      created=execFileSync('powershell.exe',['-NoLogo','-NoProfile','-NonInteractive','-Command',
        '(Get-Process -Id '+pid+' -ErrorAction Stop).StartTime.ToUniversalTime().Ticks'],
        {encoding:'utf8',timeout:15000,windowsHide:true,stdio:['ignore','pipe','ignore']}).trim();
      if (!/^\d+$/.test(created)) return null;
    } else {
      created=execFileSync('ps',['-p',String(pid),'-o','lstart='],{encoding:'utf8',timeout:3500}).trim();
      if (!created) return null;
    }
    return crypto.createHash('sha256').update(process.platform+':'+pid+':'+created).digest('hex');
  } catch { return null; }
}

// Capturing a Windows process identity launches PowerShell. Keep that work
// off the dashboard's event loop so short tasks and cancellation stay responsive.
function processIdentityAsync(pid) {
  if (process.platform!=='win32') return Promise.resolve(processIdentity(pid));
  if (!Number.isSafeInteger(pid) || pid<=0) return Promise.resolve(null);
  return new Promise(resolve=>{
    execFile('powershell.exe',['-NoLogo','-NoProfile','-NonInteractive','-Command',
      '(Get-Process -Id '+pid+' -ErrorAction Stop).StartTime.ToUniversalTime().Ticks'],
      {encoding:'utf8',timeout:15000,windowsHide:true},(err,out)=>{
        const created=String(out||'').trim();
        if (err || !/^\d+$/.test(created)) return resolve(null);
        resolve(crypto.createHash('sha256').update(process.platform+':'+pid+':'+created).digest('hex'));
      });
  });
}

// On Windows npm/npx are command scripts, not executables. Resolve the
// JavaScript entrypoint instead of passing user arguments through cmd.exe.
function npmInvocation(command,args) {
  if (process.platform !== 'win32' || !/^(npm|npx)(?:\.cmd)?$/i.test(command)) return { file:command,args };
  const tool = command.toLowerCase().replace('.cmd','');
  const candidates = [path.join(path.dirname(process.execPath),'node_modules','npm','bin',tool+'-cli.js')];
  try {
    const where=execFileSync('where.exe',[tool],{encoding:'utf8',timeout:5000});
    for (const f of where.split(/\r?\n/).filter(Boolean)) candidates.push(path.join(path.dirname(f),'node_modules','npm','bin',tool+'-cli.js'));
  } catch {}
  const script=candidates.find(f=>fs.existsSync(f));
  if (!script) throw new Error('Could not locate '+tool+' JavaScript entrypoint; reinstall Node.js with npm');
  return {file:process.execPath,args:[script,...args]};
}

module.exports = { killTree, npmInvocation, pidAlive, processIdentity, processIdentityAsync };
