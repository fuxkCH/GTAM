const test=require("node:test");
const assert=require("node:assert/strict");
const fs=require("node:fs");
const os=require("node:os");
const path=require("node:path");
const {spawn}=require("node:child_process");
const {inspectOwner}=require("../lib/control-owner.cjs");

const root=path.resolve(__dirname,"..");
const agent=path.join(root,"bin","gtam-agent.cjs");
const monitor=path.join(root,"bin","monitor.cjs");

function waitFor(file,timeout=5000,ready=()=>fs.existsSync(file)){
  const end=Date.now()+timeout;
  return new Promise((resolve,reject)=>{
    const poll=()=>{
      if(ready())return resolve();
      if(Date.now()>=end)return reject(new Error("timeout_waiting_for_"+file));
      setTimeout(poll,50);
    };
    poll();
  });
}

test("standalone agent runs the real monitor without Codex or stdin, hands off its channel and stops both cleanly",async t=>{
  const rootDir=fs.mkdtempSync(path.join(os.tmpdir(),"gtam-standalone-"));
  const data=path.join(rootDir,"data"),config=path.join(rootDir,"config.json"),state=path.join(data,"standalone.json");
  fs.mkdirSync(data);fs.writeFileSync(config,JSON.stringify({enabled:false,scanEnabled:false,scanIntervalSeconds:300}));
  const processEnv={...process.env,CODEX_HOME:rootDir,COMPACT_TRIGGER_DATA:data,COMPACT_TRIGGER_CONFIG:config};
  delete processEnv.CODEX_APP_TOOLS_PIPE_PATH;delete processEnv.CODEX_APP_TOOLS_CALLER_HOST_ID;delete processEnv.CODEX_THREAD_ID;
  const running=spawn(process.execPath,[agent,"--data-root",data,"--config-file",config],{cwd:root,env:processEnv,windowsHide:true,stdio:["ignore","ignore","pipe"]});
  t.after(async()=>{if(running.exitCode===null){try{const current=JSON.parse(fs.readFileSync(state,"utf8"));fs.writeFileSync(path.join(data,"standalone.stop"),JSON.stringify({agentPid:current.agentPid}));}catch{}await Promise.race([new Promise(resolve=>running.once("exit",resolve)),new Promise(resolve=>setTimeout(resolve,3000))]);if(running.exitCode===null)running.kill();}fs.rmSync(rootDir,{recursive:true,force:true});});
  const errors=[];running.stderr.on("data",value=>errors.push(String(value)));
  try {
    await waitFor(state);
    const deadline=Date.now()+10000;let current;
    do{try{current=JSON.parse(fs.readFileSync(state,"utf8"));}catch{}if(current?.running&&current.agentOwner&&current.monitorOwner)break;await new Promise(resolve=>setTimeout(resolve,50));}while(Date.now()<deadline);
    assert.equal(current.running,true); assert.equal(current.agentPid,running.pid); assert.ok(current.monitorPid>0);assert.equal(current.monitorOwner.parentPid,running.pid);
    process.kill(current.monitorPid,0);
    running._gtamChildPid=current.monitorPid;
  } catch(error) {
    running.kill();
    throw new Error(error.message+"\n"+errors.join(""));
  }
  const originalMonitorPid=running._gtamChildPid;
  const runtimeFile=path.join(data,"standalone-runtime.json");
  fs.writeFileSync(runtimeFile,JSON.stringify({CODEX_APP_TOOLS_PIPE_PATH:"\\\\.\\pipe\\gtam-handoff-test",CODEX_APP_TOOLS_CALLER_HOST_ID:"host",CODEX_THREAD_ID:"thread",CODEX_HOME:rootDir}));
  const handoffDeadline=Date.now()+10000;
  do{current=JSON.parse(fs.readFileSync(state,"utf8"));if(current.monitorPid&&current.monitorPid!==originalMonitorPid&&current.appToolsPipeAvailable)break;await new Promise(resolve=>setTimeout(resolve,50));}while(Date.now()<handoffDeadline);
  assert.notEqual(current.monitorPid,originalMonitorPid);assert.equal(current.appToolsPipeAvailable,true);running._gtamChildPid=current.monitorPid;
  const runtimeLog=fs.readFileSync(path.join(data,"standalone.log"),"utf8");assert.match(runtimeLog,/"event":"host_runtime_updated","hasAppToolsPipe":true/u);
  const connectedMonitorPid=current.monitorPid;
  fs.writeFileSync(runtimeFile,JSON.stringify({CODEX_APP_TOOLS_PIPE_PATH:"\\\\.\\pipe\\gtam-handoff-test",CODEX_APP_TOOLS_CALLER_HOST_ID:"host",CODEX_THREAD_ID:"different-chat",CODEX_HOME:rootDir}));
  await new Promise(resolve=>setTimeout(resolve,800));
  const afterCallerChange=JSON.parse(fs.readFileSync(state,"utf8"));
  assert.equal(afterCallerChange.monitorPid,connectedMonitorPid,"another chat using the same connection must not interrupt ongoing recovery");
  process.kill(connectedMonitorPid,0);
  const stopFile=path.join(data,"standalone.stop");
  const stopStarted=Date.now();
  fs.writeFileSync(stopFile,JSON.stringify({agentPid:running.pid}));
  await new Promise((resolve,reject)=>{running.once("exit",()=>resolve());running.once("error",reject);});
  assert.ok(Date.now()-stopStarted<1500,"clean stop should not wait for the kill fallback timer");
  const stopped=JSON.parse(fs.readFileSync(state,"utf8"));
  assert.equal(stopped.running,false);
  assert.throws(()=>process.kill(running._gtamChildPid,0),/ESRCH|EINVAL/);
});

test("the Codex MCP process hands its context to GTAM and keeps settings available without taking the scanner lock",async t=>{
  const rootDir=fs.mkdtempSync(path.join(os.tmpdir(),"gtam-runtime-handoff-"));
  const data=path.join(rootDir,"data"),config=path.join(rootDir,"config.json"),runtime=path.join(data,"standalone-runtime.json"),state=path.join(data,"standalone.json");
  fs.mkdirSync(data);fs.writeFileSync(config,JSON.stringify({enabled:true,scanEnabled:true,scanIntervalSeconds:300}));
  const owner=(await inspectOwner(process.pid,undefined,10000)).chain[0];
  fs.writeFileSync(state,JSON.stringify({running:true,agentPid:process.pid,sourceRoot:root,agentOwner:owner,version:require('../.codex-plugin/plugin.json').version}));
  const pipe="\\.\pipe\gtam-test",controlHandoff={agent:owner,owner:{nonce:"existing-handoff"}};
  fs.writeFileSync(runtime,JSON.stringify({CODEX_APP_TOOLS_PIPE_PATH:pipe,CODEX_APP_TOOLS_CALLER_HOST_ID:"host",CODEX_THREAD_ID:"previous",CODEX_HOME:rootDir,controlHandoff}));
  const unavailableOwner=path.join(rootDir,"unavailable-owner.cjs");
  fs.writeFileSync(unavailableOwner,"require("+JSON.stringify(path.join(root,"lib/control-owner.cjs"))+").createControlHandoff=async()=>{throw new Error('control_owner_unavailable');};");
  t.after(()=>fs.rmSync(rootDir,{recursive:true,force:true}));
  const running=spawn(process.execPath,["--require",unavailableOwner,monitor],{cwd:root,windowsHide:true,env:{...process.env,CODEX_HOME:rootDir,COMPACT_TRIGGER_DATA:data,COMPACT_TRIGGER_CONFIG:config,CODEX_APP_TOOLS_PIPE_PATH:"\\.\pipe\gtam-test",CODEX_APP_TOOLS_CALLER_HOST_ID:"host",CODEX_THREAD_ID:"caller"},stdio:["pipe","pipe","pipe"]});
  t.after(()=>{if(running.exitCode===null)running.kill();});
  const errors=[];running.stderr.on("data",value=>errors.push(String(value)));
  running.stdin.write(JSON.stringify({jsonrpc:"2.0",method:"notifications/initialized"})+"\n");
  try{await waitFor(runtime,5000,()=>JSON.parse(fs.readFileSync(runtime,"utf8")).CODEX_THREAD_ID==="caller");}catch(error){running.kill();throw new Error(error.message+"\n"+errors.join(""));}
  const context=JSON.parse(fs.readFileSync(runtime,"utf8"));
  assert.equal(context.CODEX_APP_TOOLS_PIPE_PATH,pipe);assert.equal(context.CODEX_THREAD_ID,"caller");
  assert.deepEqual(context.controlHandoff,controlHandoff,"a same-connection MCP refresh must preserve the published owner until another is verified");
  const reply=new Promise((resolve,reject)=>{let buffered="";const timeout=setTimeout(()=>reject(new Error("settings_tool_reply_timeout")),5000);running.stdout.on("data",chunk=>{buffered+=String(chunk);const lines=buffered.split(/\r?\n/u);buffered=lines.pop();for(const line of lines){try{const message=JSON.parse(line);if(message.id===1){clearTimeout(timeout);resolve(message);}}catch{}}});});
  running.stdin.write(JSON.stringify({jsonrpc:"2.0",id:1,method:"tools/call",params:{name:"compact_trigger_settings_update",arguments:{set:{scanEnabled:false}}}})+"\n");
  const response=await reply;assert.equal(response.error,undefined);assert.equal(response.result.structuredContent.values.scanEnabled,false);
  assert.equal(fs.existsSync(path.join(data,"monitor.lock")),false);assert.equal(fs.existsSync(path.join(data,"writer.json")),false);
  running.stdin.end();await new Promise((resolve,reject)=>{running.once("exit",()=>resolve());running.once("error",reject);});
});


test("a same-connection MCP refresh replaces the previous native handoff after verifying its own owner",async t=>{
  const rootDir=fs.mkdtempSync(path.join(os.tmpdir(),"gtam-owner-refresh-"));
  const data=path.join(rootDir,"data"),config=path.join(rootDir,"config.json"),runtime=path.join(data,"standalone-runtime.json");
  fs.mkdirSync(data);fs.writeFileSync(config,JSON.stringify({enabled:false,scanEnabled:false}));
  const owner=(await inspectOwner(process.pid,undefined,10000)).chain[0];
  fs.writeFileSync(path.join(data,"standalone.json"),JSON.stringify({running:true,agentPid:process.pid,sourceRoot:root,agentOwner:owner,version:require('../.codex-plugin/plugin.json').version}));
  const pipe="native-refresh-pipe",previous={agent:owner,publisher:{pid:1},owner:{nonce:"previous-handoff"}};
  fs.writeFileSync(runtime,JSON.stringify({CODEX_APP_TOOLS_PIPE_PATH:pipe,CODEX_APP_TOOLS_CALLER_HOST_ID:"host",CODEX_THREAD_ID:"previous",CODEX_HOME:rootDir,controlHandoff:previous}));
  const preload=path.join(rootDir,"verified-owner.cjs");
  fs.writeFileSync(preload,"require("+JSON.stringify(path.join(root,"lib/control-owner.cjs"))+").createControlHandoff=async(settings,agent)=>({agent,publisher:{pid:process.pid},owner:{nonce:'verified-current-owner'}});");
  const running=spawn(process.execPath,["--require",preload,monitor],{cwd:root,windowsHide:true,env:{...process.env,CODEX_HOME:rootDir,COMPACT_TRIGGER_DATA:data,COMPACT_TRIGGER_CONFIG:config,CODEX_APP_TOOLS_PIPE_PATH:pipe,CODEX_APP_TOOLS_CALLER_HOST_ID:"host",CODEX_THREAD_ID:"caller"},stdio:["pipe","ignore","pipe"]});
  const closed=new Promise(resolve=>running.once("close",resolve));
  t.after(async()=>{if(running.exitCode===null)running.kill();await closed;fs.rmSync(rootDir,{recursive:true,force:true});});
  const errors=[];running.stderr.on("data",value=>errors.push(String(value)));
  running.stdin.write(JSON.stringify({jsonrpc:"2.0",method:"notifications/initialized"})+"\n");
  try{await waitFor(runtime,5000,()=>JSON.parse(fs.readFileSync(runtime,"utf8")).CODEX_THREAD_ID==="caller");}catch(error){throw new Error(error.message+"\n"+errors.join(""));}
  const handoff=JSON.parse(fs.readFileSync(runtime,"utf8")).controlHandoff;
  assert.equal(handoff.owner.nonce,"verified-current-owner");
  assert.equal(handoff.publisher.pid,running.pid);
  assert.deepEqual(handoff.agent,owner);
  running.stdin.end();await closed;
});


test("a configuration-only MCP without AppTools cannot replace the live Agent runtime",async t=>{
 const rootDir=fs.mkdtempSync(path.join(os.tmpdir(),"gtam-config-only-handoff-"));
 const data=path.join(rootDir,"data"),config=path.join(rootDir,"config.json"),runtime=path.join(data,"standalone-runtime.json");
 fs.mkdirSync(data);fs.writeFileSync(config,JSON.stringify({enabled:false,scanEnabled:false}));
 const owner=(await inspectOwner(process.pid,undefined,10000)).chain[0];
 fs.writeFileSync(path.join(data,"standalone.json"),JSON.stringify({running:true,agentPid:process.pid,sourceRoot:root,agentOwner:owner,version:require('../.codex-plugin/plugin.json').version}));
 const previous={CODEX_APP_TOOLS_PIPE_PATH:"live-desktop-pipe",CODEX_APP_TOOLS_CALLER_HOST_ID:"host",CODEX_THREAD_ID:"previous",CODEX_HOME:rootDir,controlHandoff:{agent:owner,owner:{nonce:"live-owner"}}};
 const original=JSON.stringify(previous);fs.writeFileSync(runtime,original);
 const env={...process.env,CODEX_HOME:rootDir,COMPACT_TRIGGER_DATA:data,COMPACT_TRIGGER_CONFIG:config};
 for(const key of ["CODEX_APP_TOOLS_PIPE_PATH","CODEX_APP_TOOLS_CALLER_HOST_ID","CODEX_THREAD_ID"])delete env[key];
 const running=spawn(process.execPath,[monitor],{cwd:root,windowsHide:true,env,stdio:["pipe","pipe","pipe"]});
 const closed=new Promise(resolve=>running.once("close",resolve));
 t.after(async()=>{if(running.exitCode===null)running.kill();await closed;fs.rmSync(rootDir,{recursive:true,force:true});});
 const reply=new Promise((resolve,reject)=>{
  let buffered="";const timer=setTimeout(()=>reject(new Error("configuration_query_timeout")),10000);
  running.stdout.on("data",chunk=>{buffered+=chunk;const lines=buffered.split(/\r?\n/u);buffered=lines.pop();for(const line of lines){const message=JSON.parse(line);if(message.id===1){clearTimeout(timer);resolve(message);}}});
 });
 running.stderr.resume();
 running.stdin.write(JSON.stringify({jsonrpc:"2.0",method:"notifications/initialized"})+"\n");
 running.stdin.write(JSON.stringify({jsonrpc:"2.0",id:1,method:"tools/call",params:{name:"compact_trigger_settings_read",arguments:{}}})+"\n");
 const response=await reply;assert.equal(response.error,undefined);
 assert.equal(fs.readFileSync(runtime,"utf8"),original,"a configuration reader must preserve the verified Desktop channel byte for byte");
 assert.equal(fs.existsSync(path.join(data,"monitor.lock")),false);
 assert.equal(fs.existsSync(path.join(data,"writer.json")),false);
 running.stdin.end();assert.equal(await closed,0);
});

test('simultaneous Desktop MCPs keep the live publisher after a temporary MCP exits',async t=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'gtam-publishers-'));
 const file=path.join(dir,'standalone-runtime.json');
 const config=path.join(dir,'config.json');
 fs.writeFileSync(config,JSON.stringify({enabled:false,scanEnabled:false}));
 const agentOwner=(await inspectOwner(process.pid,undefined,10000)).chain[0];
 fs.writeFileSync(path.join(dir,'standalone.json'),JSON.stringify({running:true,agentPid:process.pid,sourceRoot:root,agentOwner,version:require('../.codex-plugin/plugin.json').version}));
 const preload=path.join(dir,'publisher.cjs');
 const service={nonce:'shared',serverPid:20,gatewayPid:19,directory:dir,socketPath:path.join(dir,'server.sock'),executable:process.execPath};
 fs.writeFileSync(preload,"require("+JSON.stringify(path.join(root,'lib/control-owner.cjs'))+").createControlHandoff=async(settings,agent)=>({agent,publisher:{...agent,pid:process.pid},owner:"+JSON.stringify(service)+"});");
 const env={...process.env,CODEX_HOME:dir,COMPACT_TRIGGER_DATA:dir,COMPACT_TRIGGER_CONFIG:config,CODEX_APP_TOOLS_PIPE_PATH:'desktop-pipe',CODEX_APP_TOOLS_CALLER_HOST_ID:'host'};
 t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
 async function publish(id,pipe=env.CODEX_APP_TOOLS_PIPE_PATH){
  const child=spawn(process.execPath,['--require',preload,monitor],{cwd:root,windowsHide:true,env:{...env,CODEX_THREAD_ID:id,CODEX_APP_TOOLS_PIPE_PATH:pipe},stdio:['pipe','pipe','inherit']});
  const closed=new Promise(resolve=>child.once('close',resolve));
  t.after(async()=>{if(child.exitCode===null)child.kill();await closed;});
  child.stdin.write(JSON.stringify({jsonrpc:'2.0',method:'notifications/initialized'})+'\n');
  child.stdin.write(JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'compact_trigger_settings_read',arguments:{}}})+'\n');
  const [reply]=await require('node:events').once(child.stdout,'data',{signal:AbortSignal.timeout(15000)});
  assert.equal(JSON.parse(reply).error,undefined);
  return {child,closed};
 }
 const publishers=()=>{
  const handoff=JSON.parse(fs.readFileSync(file)).controlHandoff;
  return [handoff.publisher,...(handoff.otherPublishers||[])].map(item=>item.pid).sort();
 };
 const [a,b]=await Promise.all([publish('a'),publish('b')]);
 assert.deepEqual(publishers(),[a.child.pid,b.child.pid].sort());
 const temporary=await publish('temporary');
 temporary.child.stdin.end();await temporary.closed;
 const c=await publish('c');
 assert.deepEqual(publishers(),[a.child.pid,b.child.pid,c.child.pid].sort());
 const other=await publish('different','other-pipe');
 assert.deepEqual(publishers(),[other.child.pid]);
});
