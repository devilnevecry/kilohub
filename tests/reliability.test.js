'use strict';
const assert=require('node:assert/strict');
const test=require('node:test');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const http=require('node:http');
const {spawn}=require('node:child_process');
const ROOT=path.resolve(__dirname,'..');
const HOME=fs.mkdtempSync(path.join(os.tmpdir(),'kilohub-reliability-'));
process.env.NK_HOME=HOME;
process.env.NK_ACCOUNTS='3';
process.env.NK_FAKE_KILO='1';
process.env.NK_FAKE_MODELS='1';
process.env.NK_NO_TERMINAL='1';
process.env.TG_API_BASE='http://127.0.0.1:9';
const S=require('../core/state');
const mcp=require('../core/mcp');
const telegram=require('../core/telegram');
const control=require('../core/telegram-control');
const paths=require('../core/paths');
const scheduler=require('../core/scheduler');
const sleep=(ms)=>new Promise(r=>setTimeout(r,ms));
S.load();

test.after(()=>{
  telegram.updateConfig({enabled:false,commandsEnabled:false});
  control.stop();
  scheduler.stop();
  S.flush();
  fs.rmSync(HOME,{recursive:true,force:true});
});

test('persisted PID ownership is verifiable without touching a process',async()=>{
  const proc=require('../core/proc');
  assert.equal(proc.pidAlive(process.pid),true);
  const identity=await proc.processIdentityAsync(process.pid);
  assert.ok(identity && /^[0-9a-f]{64}$/.test(identity));
  assert.equal(proc.processIdentity(-1),null);
  assert.equal(await proc.processIdentityAsync(-1),null);
});

test('state retention never evicts active jobs or their ancestors',()=>{
  const parent={id:'parent',status:'done',createdAt:0};
  const history=Array.from({length:450},(_,i)=>({id:'h'+i,status:'done',createdAt:i+1}));
  const queued={id:'q',status:'queued',parentTask:'parent',createdAt:1};
  const retained=S.retainTasks([parent,queued,...history]);
  assert.ok(retained.includes(parent));
  assert.ok(retained.includes(queued));
  assert.equal(retained.length,402);
});

test('state restart restores a queued job missing from queue',()=>{
  const t=S.addTask({prompt:'fixture',title:'fixture',account:'account1',project:HOME});
  S.dequeue(t.id);
  S.flush();
  S.load();
  assert.ok(S.queuedTasks().some(x=>x.id===t.id));
  S.updateTask(t.id,{status:'cancelled'});
  S.dequeue(t.id);
});

test('custom stdio MCP verification uses the correct account registry',async()=>{
  mcp.addCustom({id:'fixture-local',command:[process.execPath,path.join(ROOT,'tests','fixtures','mcp-stdio.js')]},['account2']);
  mcp.setForAgent('account2',['hub','fixture-local','filesystem']);
  assert.ok(mcp.configFor('account2').filesystem.command.includes('{env:NK_PROJECT}'));
  assert.equal(mcp.configFor('account2').hub.timeout,330000);
  await assert.rejects(mcp.verify('fixture-local','account1'),/not found/);
  const result=await mcp.verify('fixture-local','account2');
  assert.equal(result.ok,true,JSON.stringify(result));
  assert.ok(result.tools.some(t=>t.name==='fixture_echo'));
});

test('remote MCP must complete initialize and tools/list, not simply return HTTP 200',async()=>{
  const requests=[];
  const mock=http.createServer(async(req,res)=>{
    const chunks=[];
    for await(const c of req)chunks.push(c);
    const msg=JSON.parse(Buffer.concat(chunks));
    requests.push({method:msg.method,headers:req.headers});
    if(msg.method==='initialize') {
      res.setHeader('content-type','application/json');
      res.setHeader('mcp-session-id','fixture-session');
      res.end(JSON.stringify({jsonrpc:'2.0',id:msg.id,result:{protocolVersion:'2025-11-25',capabilities:{tools:{}},serverInfo:{name:'fixture',version:'1'}}}));
    }else if(msg.method==='notifications/initialized'){
      res.statusCode=202;res.end();
    }else{
      res.setHeader('content-type','text/event-stream');
      res.end('data: '+JSON.stringify({jsonrpc:'2.0',id:msg.id,result:{tools:[{name:'fixture'}]}})+'\n\n');
    }
  });
  await new Promise(r=>mock.listen(0,'127.0.0.1',r));
  try{
    const result=await mcp.probeRemote({url:'http://127.0.0.1:'+mock.address().port});
    assert.deepEqual(result.tools.map(t=>t.name),['fixture']);
    assert.equal(result.ok,true);
    assert.deepEqual(requests.map(r=>r.method),['initialize','notifications/initialized','tools/list']);
    assert.equal(requests[2].headers['mcp-session-id'],'fixture-session');
    assert.equal(requests[2].headers['mcp-protocol-version'],'2025-11-25');
  }finally{await new Promise(r=>mock.close(r));}
  const before=global.fetch;
  global.fetch=async()=>new globalThis.Response(JSON.stringify({hello:true}),{headers:{'content-type':'application/json'}});
  try{assert.equal((await mcp.probeRemote({url:'http://127.0.0.1:9'})).ok,false);}
  finally{global.fetch=before;}
});

test('agent environment contains no Telegram token or master key',()=>{
  process.env.TG_BOT_TOKEN='fake-secret';
  process.env.TELEGRAM_BOT_TOKEN='fake-secret';
  process.env.NK_MASTER_KEY_FILE='/fake-key';
  try{
    const env=paths.agentEnv('account1',{project:HOME});
    assert.equal(env.TG_BOT_TOKEN,undefined);
    assert.equal(env.TELEGRAM_BOT_TOKEN,undefined);
    assert.equal(env.NK_MASTER_KEY_FILE,undefined);
    assert.equal(env.NK_PROJECT,HOME);
  }finally{
    delete process.env.TG_BOT_TOKEN;delete process.env.TELEGRAM_BOT_TOKEN;delete process.env.NK_MASTER_KEY_FILE;
  }
});

test('fake Telegram never reaches the public API and treats ok:false as failure',async()=>{
  const fake='123456:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
  telegram.updateConfig({enabled:true,botToken:fake,chatId:'424242',adminId:'424242'});
  let requests=0;
  global.__nkTelegramFetch=async()=>{requests++;return new globalThis.Response(JSON.stringify({ok:false,error_code:403,description:fake}),{status:200});};
  try{
    const r=await telegram.sendTelegram('fixture',null);
    assert.equal(r.ok,false);
    assert.equal(r.status,403);
    assert.ok(!JSON.stringify(telegram.getConfig()).includes(fake));
    assert.ok(!JSON.stringify(telegram.getConfig()).includes('424242'));
    delete process.env.TG_API_BASE;
    await assert.rejects(telegram.callApi(fake,'getMe',{}),/loopback/);
    assert.equal(requests,1);
  }finally{delete global.__nkTelegramFetch; process.env.TG_API_BASE='http://127.0.0.1:9';}
});

test('Telegram pairing returns only the explicitly paired chat and never enables the bot',async()=>{
  telegram.updateConfig({enabled:false,commandsEnabled:false});
  const {code}=control.startPairing();
  const now=Math.floor(Date.now()/1000);
  global.__nkTelegramFetch=async()=>new globalThis.Response(JSON.stringify({ok:true,result:[
    {message:{text:'unrelated private message',date:now,chat:{id:999,type:'private'},from:{id:999}}},
    {message:{text:'/kilohub_pair '+code,date:now,chat:{id:-123,type:'group',title:'Fixture'},from:{id:424242}}}
  ]}),{status:200});
  try {
    const r=await control.findPairing();
    assert.deepEqual(r,{found:true,chatId:'-123',adminId:'424242',chatType:'group',title:'Fixture'});
    assert.equal(telegram.getConfig().commandsEnabled,false);
    assert.equal(telegram.getConfig().enabled,false);
    await assert.rejects(control.findPairing(),/expired/);
  } finally {delete global.__nkTelegramFetch;}
});

test('Telegram commands require exact admin/chat, private task confirmation and consume once',async()=>{
  telegram.updateConfig({commandsEnabled:true});
  const cfg=telegram.controlConfig();
  const replies=[];
  const send=async text=>replies.push(text);
  const msg=(text,from=424242,chat=424242,type='private')=>({text,date:Math.floor(Date.now()/1000),from:{id:from},chat:{id:chat,type}});
  assert.equal(await control.handleMessage(msg('/status',123),cfg,send),false);
  assert.equal(await control.handleMessage(msg('/status',424242,999),cfg,send),false);
  assert.equal(await control.handleMessage(msg('/status@anotherbot'),{...cfg,botUsername:'ownbot'},send),false);
  await control.handleMessage(msg('/status'),cfg,send);
  assert.match(replies.at(-1),/queued:/);
  const count=S.get().tasks.length;
  await control.handleMessage(msg('/task account1 do work',424242,424242,'group'),cfg,send);
  assert.match(replies.at(-1),/private chat/);
  await control.handleMessage(msg('/task account1 write unit tests'),cfg,send);
  const code=replies.at(-1).match(/\/confirm ([0-9a-f]+)/)[1];
  assert.equal(S.get().tasks.length,count);
  const tick=scheduler.tick;
  scheduler.tick=async()=>{};
  try{
    await control.handleMessage(msg('/confirm '+code),cfg,send);
    assert.equal(S.get().tasks.length,count+1);
    await control.handleMessage(msg('/confirm '+code),cfg,send);
    assert.equal(S.get().tasks.length,count+1);
    assert.equal(S.get().tasks.at(-1).source,'telegram');
  }finally{scheduler.tick=tick;}
});

test('real dashboard entrypoint enforces atomic delegation limits, account checks, and serial shared-project writes',async()=>{
  const home=fs.mkdtempSync(path.join(os.tmpdir(),'kilohub-server-reliability-'));
  const project=path.join(home,'workspace');fs.mkdirSync(project);
  const socket=http.createServer();await new Promise(r=>socket.listen(0,'127.0.0.1',r));
  const port=socket.address().port;await new Promise(r=>socket.close(r));
  const p=spawn(process.execPath,[path.join(ROOT,'core','server.js')],{
    cwd:ROOT,env:{...process.env,NK_HOME:home,NK_PORT:String(port),FAKE_SLEEP:'700',TG_API_BASE:'http://127.0.0.1:9'},
    stdio:['ignore','ignore','ignore']
  });
  const base='http://127.0.0.1:'+port;
  let token='';
  const api=async(method,url,body,headers={})=>{
    const res=await fetch(base+url,{method,headers:{'X-NK-Token':token,'Content-Type':'application/json',...headers},body:body?JSON.stringify(body):undefined});
    return {status:res.status,data:await res.json()};
  };
  try{
    for(let i=0;i<100;i++){
      try{if((await fetch(base+'/api/health')).ok){token=fs.readFileSync(path.join(home,'data','hub.token'),'utf8').trim();break;}}catch{}
      await sleep(100);
    }
    assert.ok(token);
    assert.equal((await api('POST','/api/settings',{delegateMaxCount:1})).status,200);
    const caller={'X-NK-Agent':'account1'};
    assert.equal((await api('POST','/api/hub/delegate',{prompt:'batch',accounts:['account2','account3']},caller)).status,400);
    assert.equal((await api('POST','/api/hub/delegate',{prompt:'self',accounts:['account1']},caller)).status,400);
    assert.equal((await api('POST','/api/hub/delegate',{prompt:'invalid',accounts:['not-an-account']},caller)).status,400);
    assert.equal((await api('GET','/api/hub/delegate',null,caller)).status,405);
    assert.equal((await api('GET','/api/hub/agents',null,{'X-NK-Agent':'../data/secret'})).status,400);
    const created=await api('POST','/api/tasks',{prompt:'offline fixture',accounts:['account1','account2'],project,worktree:false});
    assert.equal(created.status,200);
    const ids=created.data.tasks.map(t=>t.id);
    let tasks=[];
    for(let i=0;i<100;i++){
      tasks=(await api('GET','/api/state')).data.tasks.filter(t=>ids.includes(t.id));
      assert.ok(tasks.filter(t=>t.status==='running').length<=1);
      if(tasks.length===2&&tasks.every(t=>t.status==='done'))break;
      await sleep(150);
    }
    assert.equal(tasks.length,2);
    assert.ok(tasks.every(t=>t.status==='done'),JSON.stringify(tasks));
    assert.ok(tasks.every(t=>t.pin===true));
  }finally{
    try{await api('POST','/api/shutdown',{});}catch{}
    await new Promise(r=>{if(p.exitCode!==null)return r();const timer=setTimeout(()=>{p.kill();r();},5000);p.once('exit',()=>{clearTimeout(timer);r();});});
    fs.rmSync(home,{recursive:true,force:true});
  }
});
