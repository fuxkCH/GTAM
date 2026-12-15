const fs=require("node:fs");
const path=require("node:path");
const {spawn}=require("node:child_process");
const {randomUUID}=require("node:crypto");
const {inspectOwner}=require("../lib/control-owner.cjs");
const {validOwner}=require("../lib/task-state.cjs");
const {maintainEntry}=require("../lib/entry-maintenance.cjs");

const root=path.resolve(__dirname,"..");
function option(name){const index=process.argv.indexOf(name);return index>=0?process.argv[index+1]:undefined;}
const dataRoot=path.resolve(option("--data-root")||process.env.COMPACT_TRIGGER_DATA||path.join(process.env.LOCALAPPDATA||root,"Codex","plugins","compact-on-trigger"));
const configFile=path.resolve(option("--config-file")||process.env.COMPACT_TRIGGER_CONFIG||path.join(process.env.USERPROFILE||root,"plugins","compact-on-trigger","config.json"));
const entryDirectory=option("--entry-directory");
let stopMaintenance;
const stateFile=path.join(dataRoot,"standalone.json");
const runtimeFile=path.join(dataRoot,"standalone-runtime.json");
const stopFile=path.join(dataRoot,"standalone.stop");
const logFile=path.join(dataRoot,"standalone.log");
const version=(() => { try { return require("../.codex-plugin/plugin.json").version; } catch { return "unknown"; } })();
const childScript=path.join(__dirname,"monitor.cjs");
const nodePath=process.env.CODEX_MCP_NODE_PATH&&fs.existsSync(process.env.CODEX_MCP_NODE_PATH)?process.env.CODEX_MCP_NODE_PATH:process.execPath;
let child=null,childOwner=null,stopping=false,stopPromise=null,restartTimer=null,restartKillTimer=null,restartDelay=1000,restartCount=0,restartRequested=false,runtimeEnv={},runtimeWatcher=null,agentOwner=null;

function writeState(value){
  fs.mkdirSync(dataRoot,{recursive:true});
  const temp=stateFile+"."+process.pid+"."+randomUUID()+".tmp";
  fs.writeFileSync(temp,JSON.stringify(value,null,2),"utf8");
  try{fs.renameSync(temp,stateFile);}finally{try{fs.unlinkSync(temp);}catch{}}
}
function state(extra={}){return {running:!stopping,agentPid:process.pid,agentOwner,monitorPid:child?.pid||null,monitorOwner:childOwner,appToolsPipeAvailable:Boolean(runtimeEnv.CODEX_APP_TOOLS_PIPE_PATH),version,sourceRoot:root,startedAt,...extra};}
function appendLog(value){
  fs.mkdirSync(dataRoot,{recursive:true});
  fs.appendFileSync(logFile,JSON.stringify({at:new Date().toISOString(),...value})+"\n","utf8");
}
const startedAt=new Date().toISOString();
function sendInitialize(){
  if(!child?.stdin||child.stdin.destroyed)return;
  child.stdin.write(JSON.stringify({jsonrpc:"2.0",id:1,method:"initialize",params:{protocolVersion:"2025-11-25",capabilities:{},clientInfo:{name:"GTAM-agent",version}}})+"\n");
  child.stdin.write(JSON.stringify({jsonrpc:"2.0",method:"notifications/initialized",params:{}})+"\n");
}
function readRuntimeEnv(){
  try{
    const value=JSON.parse(fs.readFileSync(runtimeFile,"utf8")),next={};
    for(const key of ["CODEX_APP_TOOLS_PIPE_PATH","CODEX_APP_TOOLS_CALLER_HOST_ID","CODEX_THREAD_ID","CODEX_HOME"]){if(typeof value[key]==="string"&&value[key])next[key]=value[key];}
    return next;
  }catch{return {};}
}
function sameRuntime(a,b){return JSON.stringify(a)===JSON.stringify(b);}
function restartChild(){
  if(stopping)return;
  if(!child){startChild();return;}
  restartRequested=true;
  const current=child;
  try{current.stdin.end();}catch{}
  clearTimeout(restartKillTimer);restartKillTimer=setTimeout(()=>{restartKillTimer=null;if(child===current&&current.exitCode===null&&current.signalCode===null)try{current.kill();}catch{}},2000);
}
function runtimeChanged(){
  const next=readRuntimeEnv();if(sameRuntime(runtimeEnv,next))return;
  // A different caller can share the same live connection; keep in-flight work running.
  const connectionChanged=["CODEX_APP_TOOLS_PIPE_PATH","CODEX_APP_TOOLS_CALLER_HOST_ID","CODEX_HOME"].some(key=>runtimeEnv[key]!==next[key]);
  if(!connectionChanged){runtimeEnv=next;return;}
  runtimeEnv=next;appendLog({event:"host_runtime_updated",hasAppToolsPipe:Boolean(runtimeEnv.CODEX_APP_TOOLS_PIPE_PATH)});writeState(state({appToolsPipeAvailable:Boolean(runtimeEnv.CODEX_APP_TOOLS_PIPE_PATH)}));restartChild();
}
function scheduleRestart(){
  if(stopping||restartTimer)return;
  const delay=restartDelay;restartDelay=Math.min(restartDelay*2,60000);restartTimer=setTimeout(()=>{restartTimer=null;startChild();},delay);
  appendLog({event:"monitor_restart_scheduled",delayMs:delay,restartCount});
}
function startChild(){
  if(stopping)return;
  if(!fs.existsSync(childScript)){appendLog({event:"agent_stopped",reason:"monitor_script_missing",script:childScript});return stop();}
  child=spawn(nodePath,[childScript],{cwd:root,env:{...process.env,...runtimeEnv,COMPACT_TRIGGER_DATA:dataRoot,COMPACT_TRIGGER_CONFIG:configFile,GTAM_STANDALONE_CHILD:"1"},windowsHide:true,stdio:["pipe","ignore","pipe"]});
  const current=child;childOwner=null;
  restartCount++;
  writeState(state({monitorPid:current.pid,childStartedAt:new Date().toISOString(),restartCount}));
  current.stderr.on("data",chunk=>appendLog({event:"monitor_stderr",text:String(chunk).trimEnd()}));
  current.once("spawn",async()=>{
    try{const result=await inspectOwner(current.pid,undefined,5000),owner=result?.ok&&result.chain?.[0];if(child===current&&validOwner(owner)&&owner.parentPid===process.pid){childOwner=owner;writeState(state({monitorPid:current.pid,monitorOwner:childOwner}));}}catch(error){appendLog({event:"monitor_identity_unavailable",reason:error.message});}
    if(child===current)sendInitialize();
  });
  current.once("error",error=>appendLog({event:"monitor_spawn_error",reason:error.message}));
  current.once("exit",(code,signal)=>{
    clearTimeout(restartKillTimer);restartKillTimer=null;
    const oldPid=current.pid;if(child===current)child=null;childOwner=null;
    appendLog({event:"monitor_exit",pid:oldPid,code,signal});
    if(stopping)return finishStop();
    if(restartRequested){restartRequested=false;startChild();return;}
    writeState(state({monitorPid:null,lastMonitorExit:{code,signal,at:new Date().toISOString()}}));
    scheduleRestart();
  });
}
function finishStop(){return stopPromise;}
function stop(){
  if(stopPromise)return stopPromise;
  stopMaintenance?.();
  stopping=true;clearTimeout(restartTimer);restartTimer=null;runtimeWatcher?.close();runtimeWatcher=null;
  stopPromise=new Promise(resolve=>{
    let killTimer,finished=false;
    const finish=()=>{if(finished)return;finished=true;clearTimeout(killTimer);childOwner=null;writeState(state({running:false,monitorPid:null,monitorOwner:null,stoppedAt:new Date().toISOString()}));resolve();};
    if(!child)return finish();
    const current=child;child=null;
    current.once("exit",finish);
    killTimer=setTimeout(()=>{if(current.exitCode===null&&current.signalCode===null)try{current.kill();}catch{}},2000);
    try{current.kill("SIGTERM");}catch{finish();}
  });
  return stopPromise;
}
process.once("SIGTERM",()=>stop().then(()=>process.exit(0)));
process.once("SIGINT",()=>stop().then(()=>process.exit(0)));
process.once("uncaughtException",error=>{appendLog({event:"agent_failed",reason:error.message});stop().then(()=>process.exit(1));});
writeState(state({phase:"starting"}));
runtimeEnv=readRuntimeEnv();
try{runtimeWatcher=fs.watch(dataRoot,(_,name)=>{
  if(!name||String(name)===path.basename(runtimeFile))runtimeChanged();
  if(name&&String(name)===path.basename(stopFile)){
    try{const request=JSON.parse(fs.readFileSync(stopFile,"utf8"));if(request.agentPid===process.pid){fs.unlinkSync(stopFile);stop().then(()=>process.exit(0));}}catch{}
  }
});runtimeWatcher.on("error",error=>appendLog({event:"runtime_watch_error",reason:error.message}));}catch(error){appendLog({event:"runtime_watch_error",reason:error.message});}
inspectOwner(process.pid,undefined,15000).then(result=>{
  const owner=result?.ok&&result.chain?.[0];if(!validOwner(owner))throw new Error("standalone_agent_identity_unavailable");
  agentOwner=owner;writeState(state({phase:"running"}));startChild();
  if(entryDirectory && !stopping) stopMaintenance=maintainEntry({entryDirectory,dataRoot,configFile,log:appendLog});
}).catch(error=>{
  appendLog({event:"agent_failed",reason:error.message});stopping=true;runtimeWatcher?.close();writeState(state({running:false,phase:"identity_unavailable",reason:error.message,stoppedAt:new Date().toISOString()}));process.exit(1);
});

module.exports={startChild,stop,stateFile};
