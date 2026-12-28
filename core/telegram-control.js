'use strict';
// Opt-in, single-bot command service. Only an explicitly configured user and
// chat may trigger commands. Group commands reveal counts only. Tasks require
// a private chat and a separate short-lived confirmation.
const crypto = require('crypto');
const telegram = require('./telegram');
const { AGENT_IDS } = require('./paths');
const S = require('./state');
const log = require('./log');

const CONFIRM_TTL = 120000;
const POLL_INTERVAL = 3000;
let timer = null;
let busy = false;
let pending = null;
let lastCreated = 0;
let blockedSignature = null;
let nextPoll = 0;
let identity = null;
let pairing = null;

function signature(cfg) {
  return crypto.createHash('sha256').update(JSON.stringify([
    cfg.botToken,cfg.chatId,cfg.adminId,cfg.commandsSince,cfg.commandsEnabled
  ])).digest('hex');
}

function authorizedMessage(msg, cfg) {
  if (!msg || !msg.from || !msg.chat || msg.from.is_bot ||
      msg.forward_origin || msg.forward_from || msg.sender_chat ||
      typeof msg.text !== 'string') return false;
  return String(msg.from.id) === String(cfg.adminId) &&
    String(msg.chat.id) === String(cfg.chatId) &&
    Number(msg.date) * 1000 >= Number(cfg.commandsSince || 0) - 1000;
}

function statusText() {
  const tasks = S.get().tasks;
  const counts = { queued: 0, running: 0, done: 0, error: 0, cancelled: 0 };
  for (const t of tasks) if (Object.hasOwn(counts,t.status)) counts[t.status]++;
  return 'Kilohub\n' + Object.entries(counts).map(([k,v]) => k + ': ' + v).join('\n');
}

function agentsText() {
  return 'Accounts\n' + AGENT_IDS.map(id => id + ': ' + (S.agent(id)?.status || 'unknown')).join('\n');
}

async function handleMessage(msg, cfg, send) {
  if (!authorizedMessage(msg,cfg)) return false;
  const raw = msg.text.trim();
  // Do not inspect or react to arbitrary messages or unrelated bots in groups.
  const match = raw.match(/^\/(status|agents|help|task|confirm)(?:@([A-Za-z0-9_]+))?(?:\s+([\s\S]+))?$/i);
  if (!match) return false;
  if (match[2] && String(cfg.botUsername || '').toLowerCase() !== match[2].toLowerCase()) return false;
  const cmd = match[1].toLowerCase();
  const arg = (match[3] || '').trim();
  if (cmd === 'status') { await send(statusText()); return true; }
  if (cmd === 'agents') { await send(agentsText()); return true; }
  if (cmd === 'help') {
    await send('/status — task counts\n/agents — account status\nPrivate chat only: /task account1 <prompt> or /task orchestrator <prompt>, then /confirm <code>');
    return true;
  }
  if (msg.chat.type !== 'private' || String(cfg.chatId) !== String(cfg.adminId)) {
    await send('Task commands are available only in the configured private chat.');
    return true;
  }
  const sig = signature(cfg);
  if (cmd === 'task') {
    const parts = arg.match(/^(account\d+|orchestrator)\s+([\s\S]{1,4000})$/i);
    if (!parts) { await send('Usage: /task account1 <prompt> or /task orchestrator <prompt>'); return true; }
    const target = parts[1].toLowerCase();
    if (target !== 'orchestrator' && !AGENT_IDS.includes(target)) { await send('Unknown account'); return true; }
    if (target === 'orchestrator' && AGENT_IDS.length < 2) { await send('Orchestration requires at least two profiles'); return true; }
    pending = { sig, target, prompt: parts[2].trim(), code: crypto.randomBytes(4).toString('hex'), until: Date.now()+CONFIRM_TTL };
    await send('Confirm ' + target + ' task within two minutes: /confirm ' + pending.code + '\nTask text is not echoed.');
    return true;
  }
  if (cmd === 'confirm') {
    const request = pending;
    if (!request || request.sig !== sig || request.until < Date.now() || request.code !== arg) {
      await send('No matching pending task. Start with /task again.');
      return true;
    }
    // Consume before dispatch; Telegram update IDs are also persisted before
    // handling. A restart may require confirmation again, never duplicate run.
    pending = null;
    if (Date.now() - lastCreated < 15000 || S.queuedTasks().length >= 30) {
      await send('Queue is busy; no task was created.'); return true;
    }
    const supervisor = require('./supervisor');
    const scheduler = require('./scheduler');
    if (supervisor.stopRequested()) { await send('Emergency stop active; no task created.'); return true; }
    const orch = request.target === 'orchestrator';
    const account = orch ? scheduler.bestAgent([]) : request.target;
    if (!account || !S.agent(account)) { await send('No usable account; no task created.'); return true; }
    const a = S.agent(account);
    const task = S.addTask({
      title: request.prompt.slice(0,80), prompt: request.prompt, account,
      role: orch ? 'orchestrator' : 'code', model: a.model || null, variant: a.variant || null,
      project: a.project, worktree: true, status: 'queued', source: 'telegram', createdBy: 'telegram'
    });
    S.flush();
    lastCreated = Date.now();
    scheduler.tick().catch(() => {});
    await send('Queued ' + task.id + ' on ' + account + '. Review it in Kilohub.');
    return true;
  }
  return false;
}

async function pollOnce() {
  if (busy || Date.now() < nextPoll) return;
  const cfg = telegram.controlConfig();
  if (!cfg.commandsEnabled || !cfg.botToken || !cfg.chatId || !cfg.adminId) { pending = null; return; }
  const sig = signature(cfg);
  if (blockedSignature === sig) return;
  busy = true;
  try {
    if (!identity || identity.sig !== sig) {
      const me = await telegram.callApi(cfg.botToken, 'getMe', {});
      if (!me.result?.username) throw new Error('Bot identity unavailable');
      identity = { sig, username: me.result.username };
    }
    cfg.botUsername = identity.username;
    const response = await telegram.callApi(cfg.botToken,'getUpdates', {
      offset: Number(cfg.commandOffset) || 0, limit: 100, timeout: 0, allowed_updates:['message']
    });
    if (!Array.isArray(response.result)) throw new Error('Unexpected Telegram result');
    for (const update of response.result.sort((a,b) => a.update_id-b.update_id)) {
      const current = telegram.controlConfig();
      if (!current.commandsEnabled || signature(current) !== sig) break;
      if (!Number.isSafeInteger(update.update_id) || update.update_id < (current.commandOffset || 0)) continue;
      telegram.saveControlState({ commandOffset: update.update_id + 1 });
      await handleMessage(update.message,cfg, async text => {
        // Recheck permission immediately before communication.
        if (!telegram.controlConfig().commandsEnabled || signature(telegram.controlConfig()) !== sig) return;
        await telegram.callApi(cfg.botToken,'sendMessage',{ chat_id:cfg.chatId,text,disable_web_page_preview:true });
      });
    }
    const now = telegram.controlConfig();
    if (signature(now) === sig && now.commandStatus?.ok !== true) telegram.saveControlState({ commandStatus: { ok:true, at:Date.now() } });
  } catch (e) {
    const status = Number(e.status) || 0;
    if ([400,401,403,409].includes(status)) blockedSignature = sig;
    nextPoll = Date.now() + Math.max(10000, (Number(e.retryAfter) || 0)*1000);
    telegram.saveControlState({ commandStatus:{ ok:false, at:Date.now(), error: status ? 'HTTP ' + status : 'Connection failed' } });
    log.warn('Telegram commands paused: ' + (status || 'connection failed'));
  } finally { busy = false; }
}

function startPairing() {
  const cfg=telegram.controlConfig();
  if (cfg.commandsEnabled) throw new Error('Disable commands and save before pairing a chat');
  if (!cfg.botToken) throw new Error('Save the primary bot token first');
  pairing={sig:signature(cfg),code:crypto.randomBytes(5).toString('hex'),until:Date.now()+300000};
  return {code:pairing.code,expiresAt:pairing.until};
}

async function findPairing() {
  const cfg=telegram.controlConfig();
  if (!pairing || pairing.until<Date.now() || pairing.sig!==signature(cfg) || cfg.commandsEnabled) throw new Error('Pairing expired or configuration changed. Start again.');
  const request=pairing;
  const response=await telegram.callApi(cfg.botToken,'getUpdates',{timeout:0,limit:100,allowed_updates:['message']});
  if (pairing!==request || signature(telegram.controlConfig())!==request.sig || request.until<Date.now()) throw new Error('Pairing changed; start again');
  const pattern=new RegExp('^/kilohub_pair(?:@[A-Za-z0-9_]+)?\\s+'+pairing.code+'$','i');
  const matches=(Array.isArray(response.result)?response.result:[]).map(u=>u.message).filter(msg=>
    msg && msg.from && !msg.from.is_bot && !msg.forward_origin && !msg.sender_chat &&
    msg.chat && ['private','group','supergroup'].includes(msg.chat.type) &&
    typeof msg.text==='string' && pattern.test(msg.text.trim()) &&
    Number(msg.date)*1000>=pairing.until-301000);
  if (!matches.length) return {found:false};
  const unique=new Map(matches.map(msg=>[String(msg.chat.id)+':'+String(msg.from.id),msg]));
  if (unique.size!==1) throw new Error('Multiple chats matched; create a new pairing code');
  const msg=[...unique.values()][0];
  pairing=null;
  return {found:true,chatId:String(msg.chat.id),adminId:String(msg.from.id),chatType:msg.chat.type,
    title:msg.chat.title?String(msg.chat.title).slice(0,100):null};
}

function start() {
  if (timer) return;
  timer = setInterval(() => pollOnce().catch(() => {}), POLL_INTERVAL);
  timer.unref();
}
function stop() {
  if (timer) clearInterval(timer);
  timer = null;
  pending = null; pairing=null;
}

module.exports = { start, stop, pollOnce, handleMessage, authorizedMessage, startPairing, findPairing };
