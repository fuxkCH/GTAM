// Isolated AppTools transport for the real GTAM Agent. Only the diagnostic thread can be read.
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const net=require('node:net'),{spawn}=require('node:child_process'),{randomUUID}=require('node:crypto');
const agent=path.resolve(__dirname,'../../bin/gtam-agent.cjs');
const monitor=path.resolve(__dirname,'../../bin/monitor.cjs');
const {inspectOwner}=require('../../lib/control-owner.cjs');

async function prepareAgent({root,home,env,evidence,until,timeoutMs,inspectGoalControl=false,nativeAppTools=false}){
 const dataRoot=path.join(root,'agent-data'),config=path.join(root,'agent.json'),pipe='\\\\.\\pipe\\gtam-native-'+randomUUID();
 const stateFile=path.join(dataRoot,'standalone.json'),runtimeFile=path.join(dataRoot,'standalone-runtime.json');
 fs.mkdirSync(dataRoot);
 fs.writeFileSync(config,JSON.stringify({enabled:true,scanEnabled:!inspectGoalControl,scanIntervalSeconds:2,uiTimeoutSeconds:15,compactObservationSeconds:1,goalInspection:{enabled:inspectGoalControl,intervalMode:'independent',intervalSeconds:1},resumeGoalAfterCompact:false,triggerPatterns:['native_diagnostic_ok']}));
 const preload=path.join(__dirname,'forbid-desktop-control.cjs');
 const handoffDelay=path.join(__dirname,'control-handoff-delay.cjs');
 const settings={...env,COMPACT_TRIGGER_CONFIG:config,COMPACT_TRIGGER_DATA:dataRoot,CODEX_MCP_NODE_PATH:process.execPath,NODE_OPTIONS:'--require '+JSON.stringify(preload.replaceAll('\\','/'))};
 const mcpConfig=[
  '[mcp_servers.gtam_diagnostic]',
  'command = '+JSON.stringify(process.execPath),
  'args = '+JSON.stringify(["--require",preload,"--require",handoffDelay,monitor]),
  ...(nativeAppTools?['env_vars = '+JSON.stringify(['CODEX_APP_TOOLS_PIPE_PATH','CODEX_APP_TOOLS_CALLER_HOST_ID','CODEX_THREAD_ID'])]:[]),
  '[mcp_servers.gtam_diagnostic.env]',
  ...Object.entries({CODEX_HOME:home,COMPACT_TRIGGER_CONFIG:config,COMPACT_TRIGGER_DATA:dataRoot,...(nativeAppTools?{}:{CODEX_APP_TOOLS_PIPE_PATH:pipe,CODEX_APP_TOOLS_CALLER_HOST_ID:'local'}),TEMP:env.TEMP,TMP:env.TMP,GTAM_TEST_CONTROL_HANDOFF_DELAY_MS:"1500"}).map(([key,value])=>key+' = '+JSON.stringify(value)),
  ''
 ].join('\n');
 let child,closed,lastMonitor,lastMonitorOwner,pipeServer;
 const sockets=new Set(),requests=[];
 function read(file){try{return JSON.parse(fs.readFileSync(file,'utf8'));}catch(error){if(error.code!=='ENOENT')throw error;return null;}}
 function startPipe(client,thread){
  if(nativeAppTools)return Promise.resolve();
  if(pipeServer?.listening)return Promise.resolve();
  const serve=async request=>{
   assert.equal(request.method,'tools/call');
   assert.equal(request.params.namespace,'codex_app');
   assert.equal(request.params.threadId,thread.id);
   const tool=request.params.tool;
   const entry={tool,startedAt:new Date().toISOString()};requests.push(entry);
   try {
   assert.ok(read(runtimeFile)?.controlHandoff,'AppTools was published before the native handoff');
   const native=(await client.request('thread/read',{threadId:thread.id,includeTurns:true})).thread;
   const mapped={...native,model:'gpt-6.1-sol',reasoningEffort:'high',hostId:'local'};
   if(tool==='list_threads')return {threads:[mapped]};
   assert.equal(tool,'read_thread');
   assert.equal(request.params.arguments.threadId,thread.id);
   return {thread:mapped,turns:[...native.turns].reverse(),page:{hasMore:false}};
   } catch(error) {entry.error=error.message;throw error;}
   finally {entry.completedAt=new Date().toISOString();}
  };
  pipeServer=net.createServer(socket=>{
   sockets.add(socket);socket.on('error',()=>{});socket.once('close',()=>sockets.delete(socket));
   let bytes=Buffer.alloc(0);
   const answer=(id,result,error)=>{
    const body=Buffer.from(JSON.stringify({jsonrpc:'2.0',id,...(error?{error:{code:-32603,message:error.message}}:{result:{success:true,contentItems:[{type:'inputText',text:JSON.stringify(result)}]}})}));
    const header=Buffer.alloc(4);header.writeUInt32LE(body.length);socket.end(Buffer.concat([header,body]));
   };
   function receive(chunk){
    bytes=Buffer.concat([bytes,chunk]);
    if(bytes.length<4||bytes.length<bytes.readUInt32LE()+4)return;
    socket.off('data',receive);
    let request;try{request=JSON.parse(bytes.subarray(4,4+bytes.readUInt32LE()).toString('utf8'));}catch(error){answer(null,null,error);return;}
    serve(request).then(result=>answer(request.id,result),error=>answer(request.id,null,error));
   }
   socket.on('data',receive);
  });
  return new Promise((resolve,reject)=>{pipeServer.once('error',reject);pipeServer.listen(pipe,resolve);});
 }
 const state=()=>read(stateFile);
 async function start(){
  if(inspectGoalControl){const settings=read(config);settings.goalInspection.enabled=false;fs.writeFileSync(config,JSON.stringify(settings));}
  child=spawn(process.execPath,[agent,'--data-root',dataRoot,'--config-file',config],{env:settings,windowsHide:true,stdio:'ignore'});
  closed=new Promise((resolve,reject)=>{child.once('error',reject);child.once('close',resolve);});
  await until(()=>state()?.agentOwner,'probe_agent_identity_unavailable');
 }
 async function inspectNativeGoal(client,thread,nativeServer,expectedGoal){
  const providerCount=evidence.providerRequests.length;
  const previousMonitor=await until(()=>state()?.monitorOwner,'probe_initial_monitor_identity_unavailable');
  await startPipe(client,thread);
  const tool=await client.request("mcpServer/tool/call",{threadId:thread.id,server:"gtam_diagnostic",tool:"compact_trigger_status",arguments:{}});
  assert.notEqual(tool.isError,true,JSON.stringify(tool));
  let handoff;
  try{handoff=await until(()=>read(runtimeFile)?.controlHandoff,"probe_handoff_unavailable");}
  catch(error){
   const runtime=read(runtimeFile);
   let audit=[];try{audit=fs.readFileSync(path.join(dataRoot,'control-handoff-audit.jsonl'),'utf8').trim().split('\n').map(JSON.parse);}catch{}
   const logs=[];
   for(const name of ['standalone.log','activity.jsonl'])try{for(const line of fs.readFileSync(path.join(dataRoot,name),'utf8').trim().split('\n').slice(-30))logs.push({source:name,...JSON.parse(line)});}catch{}
   error.agentDiagnostic={agent:state(),runtime:{appToolsPresent:Boolean(runtime?.CODEX_APP_TOOLS_PIPE_PATH),controlHandoffPresent:Boolean(runtime?.controlHandoff)},handoffAudit:audit,logs,tool};
   throw error;
  }
  assert.equal(handoff.agent.pid,child.pid);assert.equal(handoff.owner.serverPid,nativeServer.pid);
  const attached=await until(()=>{const value=state();return value?.monitorOwner&&value.appToolsPipeAvailable&&value.monitorPid!==previousMonitor.pid&&value;},"probe_monitor_attachment_unconfirmed");
  lastMonitor=attached.monitorPid;lastMonitorOwner=attached.monitorOwner;assert.equal(attached.monitorOwner.parentPid,child.pid);
  const {command}=require('../../lib/control-command.cjs');
  const {findStandaloneControlOwner}=require('../../lib/control-owner.cjs');
  const {DatabaseSync}=require('node:sqlite');
  const deps={
   read:async id=>{const value=(await client.request('thread/read',{threadId:id,includeTurns:true})).thread;return {thread:value,turns:[...value.turns].reverse()};},
   goal:async id=>{const db=new DatabaseSync(path.join(home,'goals_1.sqlite'),{readOnly:true});try{return db.prepare('SELECT * FROM thread_goals WHERE thread_id=?').get(id);}finally{db.close();}}
  };
  const snapshot=await deps.read(thread.id);
  const io={find:options=>findStandaloneControlOwner({...options,parent:root,runtimeFile,pipe:read(runtimeFile).CODEX_APP_TOOLS_PIPE_PATH,pid:lastMonitor})};
  let capability;
  try{capability=await command(deps,home,snapshot,{uiTimeoutSeconds:timeoutMs/1000},'pause',{expectedGoal},{...io,inspectOnly:true});}
  catch(error){error.agentDiagnostic={runtime:read(runtimeFile),monitor:await inspectOwner(lastMonitor,undefined,timeoutMs),publisher:await inspectOwner(handoff.publisher.pid,undefined,timeoutMs)};throw error;}
  assert.equal(capability.available,true);
  assert.equal(evidence.providerRequests.length,providerCount,'A capability probe must not start a model test');
  evidence.agent={pid:child.pid,monitorPid:lastMonitor,publisherPid:handoff.publisher.pid,nativeServerPid:nativeServer.pid,goalInspection:{status:'capability_verified',reason:null,pauseAttempted:false,modelTestStarted:false,appToolsReads:requests}};
 }
 async function prepareControl(client,thread){
  await startPipe(client,thread);
  await until(()=>read(runtimeFile)?.controlHandoff,'probe_handoff_unavailable');
  const tool=await client.request('mcpServer/tool/call',{threadId:thread.id,server:'gtam_diagnostic',tool:'compact_trigger_status',arguments:{}});
  assert.notEqual(tool.isError,true,JSON.stringify(tool));
  const attached=await until(()=>{const value=state();return value?.monitorOwner&&value.appToolsPipeAvailable&&value;},'probe_monitor_attachment_unconfirmed');
  lastMonitor=attached.monitorPid;lastMonitorOwner=attached.monitorOwner;assert.equal(attached.monitorOwner.parentPid,child.pid);
  return {handoff:read(runtimeFile).controlHandoff,attached};
 }
 async function compact(client,thread,nativeServer){
  const records=path.join(dataRoot,'state'),monitorFile=path.join(dataRoot,'monitor.json');
  let receipt,handoff;
  try {
   await startPipe(client,thread);
   const tool=await client.request('mcpServer/tool/call',{threadId:thread.id,server:'gtam_diagnostic',tool:'compact_trigger_status',arguments:{}});
   assert.notEqual(tool.isError,true,JSON.stringify(tool));
   handoff=await until(()=>read(runtimeFile)?.controlHandoff,'probe_handoff_unavailable');
   assert.equal(handoff.agent.pid,child.pid);assert.equal(handoff.owner.serverPid,nativeServer.pid);
   const attached=await until(()=>{const value=state();return value?.monitorOwner&&value.appToolsPipeAvailable&&value;},'probe_monitor_attachment_unconfirmed');
   lastMonitor=attached.monitorPid;lastMonitorOwner=attached.monitorOwner;assert.equal(attached.monitorOwner.parentPid,child.pid);
   await until(()=>{const current=read(monitorFile);return current?.pid===attached.monitorPid&&current.scanCount>0?current:null;},'probe_agent_scan_not_completed',10*timeoutMs);
   receipt=await until(()=>{
    if(!fs.existsSync(records))return null;
    return fs.readdirSync(records).filter(file=>file.endsWith('.json')).map(file=>read(path.join(records,file))).find(item=>item?.id===thread.id&&['recovered','compact_unconfirmed','compact_failed','deferred'].includes(item.status));
   },'probe_agent_compact_unconfirmed',3*timeoutMs);
  } catch(error) {
   const runtime=read(runtimeFile);
   const states=fs.existsSync(records)?fs.readdirSync(records).filter(file=>file.endsWith('.json')).map(file=>read(path.join(records,file))).map(item=>({id:item.id,status:item.status,reason:item.reason,compactChannel:item.compactChannel,compactAttemptCount:item.compactAttemptCount,interruptionId:item.interruptionId,compactionTurnId:item.compactionTurnId})):[];
   const logs=[];
   for(const name of ['standalone.log','activity.jsonl']){
    try{
     const entries=fs.readFileSync(path.join(dataRoot,name),'utf8').trim().split('\n').slice(-40);
     for(const line of entries){const entry=JSON.parse(line);logs.push({source:name,...entry});}
    }catch(logError){if(logError.code!=='ENOENT')logs.push({source:name,error:logError.message});}
   }
   error.agentDiagnostic={agent:state(),monitor:read(monitorFile),monitorLock:read(path.join(dataRoot,'monitor.lock')),writer:read(path.join(dataRoot,'writer.json')),handoff:runtime?.controlHandoff?{agentPid:runtime.controlHandoff.agent?.pid,publisherPid:runtime.controlHandoff.publisher?.pid,serverPid:runtime.controlHandoff.owner?.serverPid}:null,states,appToolsReads:requests.slice(-20),monitorLog:logs};
   throw error;
  }
  evidence.agent={...(evidence.agent??{}),pid:child.pid,monitorPid:lastMonitor,publisherPid:handoff.publisher.pid,nativeServerPid:handoff.owner.serverPid,sourceTurnId:receipt.interruptionId,compactTurnId:receipt.compactionTurnId,channel:receipt.compactChannel,status:receipt.status,reason:receipt.reason,attempts:receipt.compactAttemptCount,appToolsReads:requests,appToolsTransport:nativeAppTools?"isolated packaged Desktop AppTools":"isolated test pipe backed by native thread/read"};
  assert.equal(receipt.status,"recovered",JSON.stringify(evidence.agent));
  assert.equal(receipt.compactChannel,"native");
  assert.equal(receipt.compactAttemptCount,1);
 }
 async function close(){
  try{
   if(child&&child.exitCode===null&&child.signalCode===null){
    lastMonitor??=state()?.monitorPid;lastMonitorOwner??=state()?.monitorOwner;
    fs.writeFileSync(path.join(dataRoot,'standalone.stop'),JSON.stringify({agentPid:child.pid}),{flag:'wx'});
    await until(()=>child.exitCode!==null||child.signalCode!==null,'probe_agent_exit_unconfirmed');
   }
   if(closed)assert.equal(await closed,0);
   if(lastMonitor){const actual=(await inspectOwner(lastMonitor,undefined,timeoutMs)).chain?.[0];assert.ok(!actual||lastMonitorOwner&&actual.createdAt!==lastMonitorOwner.createdAt,'original diagnostic Monitor must exit');}
   if(child)evidence.agent={...(evidence.agent??{}),pid:child.pid,monitorPid:lastMonitor,processesStopped:true};
  }finally{
   for(const socket of sockets)socket.destroy();
   if(pipeServer?.listening)await new Promise(resolve=>pipeServer.close(resolve));
  }
 }
 return {mcpConfig,start,inspectGoalControl:inspectNativeGoal,prepareControl,compact,close};
}
module.exports={prepareAgent};
