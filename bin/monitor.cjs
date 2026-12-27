const readline=require("node:readline");
const fs=require("node:fs");
const path=require("node:path");
const {config,configPath,dataRoot,codexHome,createRuntime,log}=require("../lib/runtime.cjs");
const {acquireLock,writeJson,readJson}=require("../lib/recovery.cjs");
const {TaskScheduler,RecoveryQueue}=require("../lib/task-scheduler.cjs");
const {listTasks,sameOwner}=require("../lib/task-state.cjs");
const {statusPaths}=require("../lib/recovery-status.cjs");
const {scheduleTimeout}=require("../lib/thread-events.cjs");
const {capabilities:settingsCapabilities,settingsPopupTool,settingsTools,callSettingsTool,localizedTools,configuredLanguage}=require("../lib/settings.cjs");
const {launchSettingsPopup}=require("../lib/settings-window.cjs");
const {enterWriter,currentWriterOwner}=require("../lib/writer-state.cjs");
const {setTimeout:delay}=require("node:timers/promises");
const {inspectOwner,createControlHandoff,retainPublishers}=require("../lib/control-owner.cjs");
const {controlStatus}=require("../lib/control-status.cjs");
const {openTestResults,testResultsTool,readTestResults,testResultsViewTool,testResultsThread,testResultsResource}=require('../lib/test-results.cjs');
const {AppClient}=require('../lib/app-client.cjs');
const version=require("../.codex-plugin/plugin.json").version;
const statusFile=path.join(dataRoot,"monitor.json");
const commandFile=path.resolve(__dirname,"../windows/command.ps1");
let release,scheduler,queue,standbyTimer,standbyWatcher,cacheWatcher,configWatcher,taskWatcher,writerWatcher,writerEntry,writerPromise,started=false,stopping=false,finishing=false,scanning=false,retired=false;
let delegated=false,delegationPromise=null;
async function publishRuntime(forwarded,agent,controlHandoff){
  const file=path.join(dataRoot,"standalone-runtime.json");
  // Serialize only the short read/merge/rename, after the slower process checks.
  const deadline=performance.now()+5000; // Same budget as the Agent identity check.
  let unlock;
  while(!(unlock=acquireLock(file+".lock"))){
    if(performance.now()>=deadline)throw Error("standalone_runtime_busy");
    await delay(25); // Yield between contenders for a small JSON file.
  }
  try{
    let previous;
    try{previous=readJson(file);}catch(error){if(!(error instanceof SyntaxError))throw error;}
    const sameConnection=sameOwner(previous?.controlHandoff?.agent,agent)&&
      ["CODEX_APP_TOOLS_PIPE_PATH","CODEX_APP_TOOLS_CALLER_HOST_ID","CODEX_HOME"].every(key=>previous[key]===forwarded[key]);
    if(controlHandoff){
      if(sameConnection)retainPublishers(controlHandoff,previous.controlHandoff);
      forwarded.controlHandoff=controlHandoff;
    }else if(sameConnection)forwarded.controlHandoff=previous.controlHandoff;
    writeJson(file,forwarded);
  }finally{unlock();}
}
async function delegateToStandalone(){
  if(process.env.GTAM_STANDALONE_CHILD==="1")return false;
  const owner=readJson(path.join(dataRoot,"standalone.json"));
  if(!owner?.running||owner.version!==version||!Number.isSafeInteger(owner.agentPid)||path.resolve(owner.sourceRoot||".").toLowerCase()!==path.resolve(__dirname,"..").toLowerCase())return false;
  let actual;try{actual=await inspectOwner(owner.agentPid,undefined,5000);}catch{return false;}
  if(!actual?.ok||!sameOwner(owner.agentOwner,actual.chain?.[0]))return false;
  if(!process.env.CODEX_APP_TOOLS_PIPE_PATH)return true;
  const forwarded={};for(const key of ["CODEX_APP_TOOLS_PIPE_PATH","CODEX_APP_TOOLS_CALLER_HOST_ID","CODEX_THREAD_ID","CODEX_HOME"])if(typeof process.env[key]==="string"&&process.env[key])forwarded[key]=process.env[key];
  let controlHandoff;
  try{controlHandoff=await createControlHandoff({home:codexHome,timeoutMs:5000},actual.chain[0]);}
  catch(error){if(error.message!=="control_owner_unavailable")process.stderr.write(error.message+"\n");}
  await publishRuntime(forwarded,actual.chain[0],controlHandoff);
  delegated=true;
  return true;
}
function ensureWriter(){if(!writerPromise)writerPromise=currentWriterOwner().then(owner=>enterWriter(dataRoot,{owner,version})).then(entry=>writerEntry=entry).catch(error=>{writerPromise=null;throw error;});return writerPromise;}
function monitorError(error){if(error.message.startsWith("writer_")||!writerEntry)process.stderr.write(error.message+"\n");else log({event:"monitor_failed",reason:error.message});}
function send(id,result,error) {process.stdout.write(JSON.stringify({jsonrpc:"2.0",id,...(error?{error}:{result})})+"\n");}
function status() {const settings=config(),current=readJson(statusFile)||{running:false};if(current.running&&current.pid)try{process.kill(current.pid,0);}catch(error){if(error.code==="ESRCH")current.running=false;}const report=statusPaths(dataRoot).html;return {...current,version,enabled:settings.enabled,scanEnabled:settings.scanEnabled,scanIntervalSeconds:settings.scanIntervalSeconds,resultPage:fs.existsSync(report)?report:null};}
function retry() {if(stopping||release)return;started=false;standbyTimer?.();start().catch(error=>log({event:"monitor_failed",reason:error.message}));}
async function start() {
  if(started)return;started=true;
  if(!fs.existsSync(commandFile))return stop();
  try{await ensureWriter();}catch(error){started=false;if(!stopping&&!writerWatcher&&fs.existsSync(dataRoot))writerWatcher=fs.watch(dataRoot,(_,file)=>{if(String(file)==="writer.json")start().catch(monitorError);});throw error;}
  writerWatcher?.close();writerWatcher=null;if(stopping)return finishStop();
  release=acquireLock(path.join(dataRoot,"monitor.lock"));
  if(!release) {
    if(!standbyWatcher) {
      standbyWatcher=fs.watch(dataRoot,(event,file)=>{if(!file||String(file)==="monitor.lock")retry();});
      standbyWatcher.once("error",error=>{standbyWatcher?.close();standbyWatcher=null;log({event:"monitor_watch_failed",reason:error.message});});
      // Recheck once after subscribing, closing a primary-exit race.
      setImmediate(retry);
    }
    standbyTimer=scheduleTimeout(retry,Math.ceil(config().scanIntervalSeconds*1000));
    return;
  }
  standbyTimer?.();standbyWatcher?.close();standbyWatcher=null;
  cacheWatcher=fs.watch(path.dirname(commandFile),()=>{if(!fs.existsSync(commandFile)){retired=true;if(!scanning)stop();}});
  cacheWatcher.once("error",()=>{if(!fs.existsSync(commandFile)){retired=true;if(!scanning)stop();}});
  const settingsFile=configPath(),settingsDirectory=path.dirname(settingsFile);
  if(fs.existsSync(settingsDirectory)){
    configWatcher=fs.watch(settingsDirectory,(_,file)=>{if(!file||String(file)===path.basename(settingsFile))scheduler?.refresh();});
    configWatcher.once("error",error=>{configWatcher?.close();configWatcher=null;log({event:"config_watch_failed",reason:error.message});});
  }
  const tasksDirectory=path.join(dataRoot,"tasks");fs.mkdirSync(tasksDirectory,{recursive:true});
  taskWatcher=fs.watch(tasksDirectory,()=>scheduler?.refresh());
  taskWatcher.once("error",error=>{taskWatcher?.close();taskWatcher=null;log({event:"task_watch_failed",reason:error.message});});
  let count=0;
  queue=new RecoveryQueue({execute:async job=>{const result=await createRuntime(job.id,config()).engine.recover(job.id,job.options);log({event:"recovery_completed",id:job.id,...result});},onError:(error,job)=>log({event:"recovery_error",id:job.id,reason:error.message})});
  const settings=config();
  writeJson(statusFile,{running:true,pid:process.pid,monitorVersion:version,scanCount:0,scanIntervalSeconds:settings.scanIntervalSeconds,startedAt:new Date().toISOString()});
  const runScan=async(options={})=>{
    if(!fs.existsSync(commandFile))return stop();
    scanning=true;
    try {
    const current=config();const startedAt=new Date().toISOString(),started=performance.now();
    let outcome="completed",results=[];
     try{results=await createRuntime(undefined,current).scan({...options,registerOnly:true});queue.enqueue(results.filter(result=>result.status==="queued"));}catch(error){outcome="failed";log({event:"scan_error",reason:error.message});}
    count++;
    const remaining=current.scanIntervalSeconds*1000-(performance.now()-started);
    writeJson(statusFile,{running:true,pid:process.pid,monitorVersion:version,scanCount:count,scanIntervalSeconds:current.scanIntervalSeconds,lastScanStartedAt:startedAt,lastScanCompletedAt:new Date().toISOString(),lastScanOutcome:outcome,lastScanCandidateCount:results.length,lastScanUnresolvedCount:results.filter(item=>item.status!=="recovered").length,lastScanResults:results,nextScanAt:new Date(Date.now()+(remaining>0?remaining:current.scanIntervalSeconds*1000)).toISOString()});
    log({event:count===1?"startup_scan":"fallback_scan",scanCount:count,scanIntervalSeconds:current.scanIntervalSeconds,outcome});
    }finally{scanning=false;if(stopping)finishStop();else if(retired)stop();}
   };
  scheduler=new TaskScheduler({config,scan:()=>runScan(),inspect:async()=>{if(!fs.existsSync(commandFile))return stop();const current=config();const result=await createRuntime(undefined,current).inspect();log({event:"goal_inspection_scan",resultCount:result.length,unresolvedCount:result.filter(item=>!['recovered','inspection_passed'].includes(item.status)).length});return result;},retry:due=>runScan({retryTasks:due}),listTasks:()=>listTasks(dataRoot),onError:error=>log({event:"scheduler_error",reason:error.message})});
  await scheduler.start();
}
function stop() {
  if(stopping)return;stopping=true;scheduler?.stop();standbyTimer?.();standbyWatcher?.close();cacheWatcher?.close();configWatcher?.close();taskWatcher?.close();writerWatcher?.close();
  queue?.stop().catch(monitorError);
  if(release)writeJson(statusFile,{...status(),stopping:true});
  if(!scanning)finishStop();
}
async function finishStop(){if(finishing)return;finishing=true;try{await queue?.stop();await writerPromise?.catch(()=>{});if(release){const current=status();writeJson(statusFile,{...current,running:false});release();release=null;}await writerEntry?.release();}catch(error){process.stderr.write(error.message+"\n");}finally{process.exit(0);}}
const input=readline.createInterface({input:process.stdin,crlfDelay:Infinity});
input.on("line",async line=>{
  let message;
  try{message=JSON.parse(line);}catch{return send(null,null,{code:-32700,message:"Invalid JSON"});}
  const {id,method,params}=message;
  if(method==="initialize")return send(id,{protocolVersion:params?.protocolVersion||"2025-11-25",capabilities:{tools:{},resources:{},experimental:{'openai/settings':settingsCapabilities}},serverInfo:{name:"GTAM",version}});
  if(method==="notifications/initialized"){if(delegationPromise)return;delegationPromise=delegateToStandalone().then(active=>{delegated=active;if(!active)return start().catch(monitorError);},error=>{monitorError(error);return start().catch(monitorError);});return;}
  if(method==="ping")return send(id,{});
  if(method==="tools/list")return send(id,{tools:[{name:"compact_trigger_status",description:"Read local compact trigger scanner status and configured interval.",inputSchema:{type:"object",properties:{},additionalProperties:false},annotations:{readOnlyHint:true,destructiveHint:false,openWorldHint:false}},testResultsTool(configuredLanguage()),testResultsViewTool(configuredLanguage()),...localizedTools()]});
  if(method==='resources/list'){
    const {text,_meta,...resource}=testResultsResource(configuredLanguage());
    return send(id,{resources:[resource]});
  }
  if(method==='resources/read'){
    const resource=testResultsResource(configuredLanguage());
    if(params?.uri!==resource.uri)return send(id,null,{code:-32602,message:'Unknown resource'});
    return send(id,{contents:[resource]});
  }
  if(method==='tools/call'&&params?.name==='gtam_test_results_view'){
    try{
      const args=params.arguments;
      if(!args||typeof args!=='object'||Array.isArray(args)||Object.keys(args).length)throw new Error('test_results_invalid_arguments');
      const threadId=testResultsThread(params._meta);
      const result=readTestResults(dataRoot,threadId,{language:configuredLanguage()});
      return send(id,{content:[{type:'text',text:JSON.stringify(result)}],structuredContent:result});
    }catch(error){return send(id,{isError:true,content:[{type:'text',text:error.message}]});}
  }
  if(method==='tools/call'&&params?.name==='gtam_test_results_open'){
    if(stopping)return send(id,{isError:true,content:[{type:'text',text:'writer_stopping'}]});
    const args=params.arguments;
    if(!args||typeof args.threadId!=='string'||!args.threadId.trim()||Object.keys(args).some(key=>key!=='threadId'))return send(id,{isError:true,content:[{type:'text',text:'test_results_thread_required'}]});
    try{
      await delegationPromise;
      if(!delegated)await ensureWriter();
      const result=await openTestResults(new AppClient(args.threadId),dataRoot,args.threadId,{language:configuredLanguage()});
      return send(id,{content:[{type:'text',text:JSON.stringify(result)}],structuredContent:result});
    }catch(error){return send(id,{isError:true,content:[{type:'text',text:error.message}]});}
  }
  if(method==="tools/call" && params?.name===settingsPopupTool.name){if(stopping)return send(id,{isError:true,content:[{type:"text",text:"writer_stopping"}]});if(!params.arguments||typeof params.arguments!=="object"||Array.isArray(params.arguments)||Object.keys(params.arguments).length)return send(id,{isError:true,content:[{type:"text",text:"settings_popup_invalid_arguments"}]});launchSettingsPopup().then(()=>send(id,{content:[{type:"text",text:require('../lib/i18n.cjs').messages(configuredLanguage()).opened}],structuredContent:{opened:true}}),error=>send(id,{isError:true,content:[{type:"text",text:"settings_popup_launch_failed: "+error.message}]}));return;}
  if(method==="tools/call" && settingsTools.some(tool=>tool.name===params?.name)){if(stopping)return send(id,null,{code:-32000,message:"writer_stopping"});Promise.resolve(delegationPromise).then(()=>delegated?callSettingsTool(params.name,params.arguments):ensureWriter().then(()=>callSettingsTool(params.name,params.arguments))).then(result=>send(id,result),error=>send(id,null,{code:-32000,message:error.message}));return;}
  if(method==="tools/call" && params?.name==="compact_trigger_status"){
    await delegationPromise;
    const entryDirectory=process.env.GTAM_NATIVE_ENTRY_ROOT||path.join(process.env.LOCALAPPDATA||require('node:os').tmpdir(),'GTAM/control');
    const connection=await controlStatus({dataRoot,home:codexHome,installedRoot:path.resolve(__dirname,'..'),version,entryDirectory});
    return send(id,{content:[{type:"text",text:JSON.stringify({...status(),connection})}]});
  }
  if(id!==undefined)send(id,null,{code:-32601,message:"Method not found"});
});
input.once("close",stop);process.once("SIGTERM",stop);process.once("SIGINT",stop);
