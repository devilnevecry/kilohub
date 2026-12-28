'use strict';
const readline = require('node:readline');
readline.createInterface({input:process.stdin}).on('line',line=>{
  const message=JSON.parse(line);
  if (message.id===undefined) return;
  const result=message.method==='initialize'
    ? {protocolVersion:message.params.protocolVersion,capabilities:{tools:{}},serverInfo:{name:'fixture',version:'1'}}
    : {tools:[{name:'fixture_echo',description:'Offline fixture'}]};
  process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:message.id,result})+'\n');
});
