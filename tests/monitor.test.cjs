const test=require("node:test");
const assert=require("node:assert/strict");
const fs=require("node:fs");
const path=require("node:path");
const os=require("node:os");
const net=require("node:net");
const {spawn}=require("node:child_process");
const readline=require("node:readline");
const {once}=require("node:events");
test("MCP startup scan, configurable timer, deduplication and primary process failover",{timeout:30000},async t=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),"compact-monitor-"));
 const file=path.join(root,"config.json");fs.writeFileSync(file,JSON.stringify({enabled:true,scanEnabled:true,scanIntervalSeconds:0.15}));
 const pipe=process.platform==="win32"?"\\\\.\\pipe\\compact-monitor-test-"+process.pid:path.join(root,"pipe");
 let scans=0;let notify;const scanHappened=()=>new Promise(r=>notify=r);
 const server=net.createServer(socket=>{
  let pending=Buffer.alloc(0);
  socket.on("data",chunk=>{
   pending=Buffer.concat([pending,chunk]);if(pending.length<4||pending.length<4+pending.readUInt32LE())return;
   const message=JSON.parse(pending.subarray(4));let result;
   if(message.params.tool==="read_thread")result={thread:{id:"caller",status:{type:"idle"}},turns:[{id:"real-caller-turn",status:"completed",items:[]}]};
   else {assert.equal(message.params.tool,"list_threads");assert.equal(message.params.turnId,"real-caller-turn");scans++;result={threads:[],nextCursor:null};notify?.();}
   const bytes=Buffer.from(JSON.stringify({jsonrpc:"2.0",id:message.id,result:{success:true,contentItems:[{type:"inputText",text:JSON.stringify(result)}]}}));
   const frame=Buffer.alloc(4+bytes.length);frame.writeUInt32LE(bytes.length);bytes.copy(frame,4);socket.end(frame);
  });
 });
 server.listen(pipe);await once(server,"listening");
 const children=[];
 t.after(async()=>{for(const child of children){child.stdin.end();if(child.exitCode===null&&child.signalCode===null)await once(child,"exit");}await new Promise(r=>server.close(r));fs.rmSync(root,{recursive:true,force:true});});
 function client(){
  const child=spawn(process.execPath,[path.join(__dirname,"../bin/monitor.cjs")],{windowsHide:true,env:{...process.env,CODEX_HOME:root,COMPACT_TRIGGER_DATA:root,COMPACT_TRIGGER_CONFIG:file,CODEX_APP_TOOLS_PIPE_PATH:pipe,CODEX_THREAD_ID:"caller"},stdio:["pipe","pipe","pipe"]});children.push(child);
  const responses=new Map();const lines=readline.createInterface({input:child.stdout});lines.on("line",line=>{const msg=JSON.parse(line);responses.get(msg.id)?.(msg.result);});
  let id=0;return {async request(method,params){const next=++id;return new Promise(resolve=>{responses.set(next,resolve);child.stdin.write(JSON.stringify({jsonrpc:"2.0",id:next,method,params})+"\n");});},notify(method){child.stdin.write(JSON.stringify({jsonrpc:"2.0",method})+"\n");}};
 }
 const a=client(),b=client();
 await a.request("initialize",{protocolVersion:"2025-11-25"});await b.request("initialize",{protocolVersion:"2025-11-25"});
 const first=scanHappened();a.notify("notifications/initialized");b.notify("notifications/initialized");await first;
 assert.equal(scans,1);
 const next=scanHappened();await next;assert.equal(scans,2);
 const status=await a.request("tools/call",{name:"compact_trigger_status",arguments:{}});
 const data=JSON.parse(status.content[0].text);assert.equal(data.scanIntervalSeconds,0.15);assert.equal(data.running,true);
 assert.equal(data.lastScanCandidateCount,0);assert.equal(data.lastScanUnresolvedCount,0);assert.deepEqual(data.lastScanResults,[]);
 assert.equal((await a.request("tools/list",{})).tools[0].annotations.readOnlyHint,true);
 const continued=scanHappened();const primary=children.find(child=>child.pid===data.pid);primary.kill();await once(primary,"exit");await continued;assert.ok(scans>=3);
});
for(const retirement of ["shutdown","removed-script"])test("a standby takes over on "+retirement+" without waiting for the scan interval",{timeout:30000},async t=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),"compact-monitor-handoff-")),file=path.join(root,"config.json");
 fs.writeFileSync(file,JSON.stringify({enabled:true,scanEnabled:true,scanIntervalSeconds:300}));
 const pipe=process.platform==="win32"?"\\\\.\\pipe\\compact-monitor-handoff-"+process.pid:path.join(root,"pipe");
 const children=[],sockets=new Set();let scans=0,changed;
 const server=net.createServer(socket=>{sockets.add(socket);socket.once("close",()=>sockets.delete(socket));let pending=Buffer.alloc(0);socket.on("data",chunk=>{
  pending=Buffer.concat([pending,chunk]);if(pending.length<4||pending.length<4+pending.readUInt32LE())return;
  const message=JSON.parse(pending.subarray(4));
  const result=message.params.tool==="read_thread"?{thread:{id:"caller",status:{type:"idle"}},turns:[{id:"caller-turn",status:"completed",items:[]}]}:{threads:[]};
  if(message.params.tool==="list_threads"){scans++;changed?.();}
  const bytes=Buffer.from(JSON.stringify({jsonrpc:"2.0",id:message.id,result:{success:true,contentItems:[{type:"inputText",text:JSON.stringify(result)}]}})),frame=Buffer.alloc(4+bytes.length);frame.writeUInt32LE(bytes.length);bytes.copy(frame,4);socket.end(frame);
 });});
 server.listen(pipe);await once(server,"listening");
 t.after(async()=>{for(const child of children){child.stdin.end();if(child.exitCode===null&&child.signalCode===null)await once(child,"exit");}for(const socket of sockets)socket.destroy();await new Promise(r=>server.close(r));fs.rmSync(root,{recursive:true,force:true});});
 let copied;
 if(retirement==="removed-script") {
  copied=path.join(root,"old-plugin");fs.mkdirSync(path.join(copied,"bin"),{recursive:true});fs.mkdirSync(path.join(copied,".codex-plugin"));fs.mkdirSync(path.join(copied,"windows"));
  fs.copyFileSync(path.join(__dirname,"../config.defaults.json"),path.join(copied,"config.defaults.json"));for(const name of ["lease-file.ps1","control-owner.ps1","control-process.ps1"])fs.copyFileSync(path.join(__dirname,"../windows",name),path.join(copied,"windows",name));
  fs.cpSync(path.join(__dirname,"../locales"),path.join(copied,"locales"),{recursive:true});
  fs.copyFileSync(path.join(__dirname,"../bin/monitor.cjs"),path.join(copied,"bin/monitor.cjs"));fs.cpSync(path.join(__dirname,"../lib"),path.join(copied,"lib"),{recursive:true});fs.cpSync(path.join(__dirname,"../vendor"),path.join(copied,"vendor"),{recursive:true});fs.copyFileSync(path.join(__dirname,"../.codex-plugin/plugin.json"),path.join(copied,".codex-plugin/plugin.json"));fs.writeFileSync(path.join(copied,"windows/command.ps1"),"# owned test script");
 }
 function client(plugin=path.join(__dirname,"..")){const child=spawn(process.execPath,[path.join(plugin,"bin/monitor.cjs")],{windowsHide:true,env:{...process.env,CODEX_HOME:root,COMPACT_TRIGGER_DATA:root,COMPACT_TRIGGER_CONFIG:file,CODEX_APP_TOOLS_PIPE_PATH:pipe,CODEX_THREAD_ID:"caller"},stdio:["pipe","pipe","pipe"]});children.push(child);return child;}
 const a=client(copied),b=client();
 const first=new Promise(resolve=>changed=resolve);a.stdin.write(JSON.stringify({jsonrpc:"2.0",method:"notifications/initialized"})+"\n");await first;
 const standbyReady=new Promise(resolve=>{const lines=readline.createInterface({input:b.stdout});lines.on("line",line=>{if(JSON.parse(line).id===1)resolve();});});
 b.stdin.write(JSON.stringify({jsonrpc:"2.0",method:"notifications/initialized"})+"\n"+JSON.stringify({jsonrpc:"2.0",id:1,method:"ping"})+"\n");await standbyReady;
 const next=new Promise((resolve,reject)=>{const timer=setTimeout(()=>reject(new Error("standby waited for the five-minute fallback timer")),10000);changed=()=>{clearTimeout(timer);resolve();};});
 if(copied)fs.unlinkSync(path.join(copied,"windows/command.ps1"));else a.stdin.end();await next;assert.equal(scans,2);
});
