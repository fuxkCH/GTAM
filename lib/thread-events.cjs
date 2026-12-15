const fs=require("node:fs");
const path=require("node:path");
const os=require("node:os");
const {DatabaseSync}=require("node:sqlite");
const {MAX_WAIT_SECONDS}=require("./exception-policy.cjs");
function scheduleTimeout(callback,delayMs,timers=globalThis) {
 if(typeof delayMs!=="number"||!Number.isFinite(delayMs)||delayMs<0)throw new Error("invalid_timeout");
 const now=timers.now||(()=>performance.now());let remaining=Math.ceil(Math.min(delayMs,MAX_WAIT_SECONDS*1000)),last=now(),timer,cancelled=false;
 const arm=()=>{timer=timers.setTimeout(wake,Math.ceil(remaining));};
 function wake(){
  if(cancelled)return;const current=now();remaining=Math.max(0,remaining-Math.max(0,current-last));last=current;
  if(remaining>0)return arm();cancelled=true;return callback();
 }
 arm();return ()=>{cancelled=true;timers.clearTimeout(timer);};
}
function rolloutFile(id,root) {
 const file=path.join(root,"state_5.sqlite");if(!fs.existsSync(file))return;
 const db=new DatabaseSync(file,{readOnly:true});
 try{return db.prepare("SELECT rollout_path FROM threads WHERE id=?").get(id)?.rollout_path;}finally{db.close();}
}
async function waitForThreadState(read,id,{timeoutMs,predicate,signal,root=process.env.CODEX_HOME||path.join(process.env.USERPROFILE||os.homedir(),".codex"),watch=fs.watch,rolloutPath=rolloutFile(id,root),timers=globalThis}={}) {
 const now=timers.now||(()=>performance.now()),startedAt=now();
 if(timeoutMs!=null&&(typeof timeoutMs!=="number"||!Number.isFinite(timeoutMs)||timeoutMs<0))throw new Error("invalid_timeout");
 const limit=timeoutMs==null?null:Math.min(timeoutMs,MAX_WAIT_SECONDS*1000);
 if(predicate(await read(id)))return true;
 return new Promise((resolve,reject)=>{
  const watchers=[];let cancelTimer,settled=false,checking=false,dirty=false;
  const finish=(result,error)=>{
   if(settled)return;settled=true;cancelTimer?.();signal?.removeEventListener("abort",abort);for(const watcher of watchers)watcher.close();error?reject(error):resolve(result);
  };
  const abort=()=>finish(false);
  async function check(){
   dirty=true;if(checking)return;checking=true;
   try{
    while(dirty&&!settled){
     dirty=false;
     if(predicate(await read(id)))finish(true);
    }
   }catch(error){finish(false,error);}finally{checking=false;}
  }
  try {
   const watcher=watch(root,(event,file)=>{
    // Committed chat/rollout updates change local SQLite files. No timer polls
    // or active caller turn are required to observe a completed source chat.
    if(!file || /^(?:state_5|thread_history_1)\.sqlite(?:-wal)?$/u.test(String(file)))check();
   });
   watchers.push(watcher);
   watcher.once("error",error=>finish(false,error));
   if(rolloutPath && fs.existsSync(path.dirname(rolloutPath))) {
    const rolloutWatcher=watch(path.dirname(rolloutPath),(event,file)=>{if(!file||String(file)===path.basename(rolloutPath))check();});
    watchers.push(rolloutWatcher);rolloutWatcher.once("error",error=>finish(false,error));
   }
   if(limit!==null)cancelTimer=scheduleTimeout(()=>finish(false),Math.ceil(Math.max(0,limit-(now()-startedAt))),timers);
   signal?.addEventListener("abort",abort,{once:true});if(signal?.aborted)return finish(false);
   // Close the race between the first read and subscribing to storage events.
   check();
  }catch(error){finish(false,error);}
 });
}
const waitForIdle=(read,id,options)=>waitForThreadState(read,id,{...options,predicate:snapshot=>snapshot.thread.status?.type!=="active"});
module.exports={waitForIdle,waitForThreadState,rolloutFile,scheduleTimeout};
