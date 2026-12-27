const {spawn} = require("node:child_process");
const path = require("node:path");
const {scheduleTimeout}=require("./thread-events.cjs");
function execute(file,args,input,timeoutMs=30000,env=process.env) {
  return new Promise((resolve,reject)=>{
    const child=spawn(file,args,{env,windowsHide:true,stdio:["pipe","pipe","pipe"]});let out="",err="";
    const cancelTimer=scheduleTimeout(()=>{child.kill();reject(new Error("desktop_process_timeout"));},timeoutMs);
    child.stdout.on("data",data=>out+=data);child.stderr.on("data",data=>err+=data);
    child.once("error",error=>{cancelTimer();reject(error);});
    child.once("close",()=>{cancelTimer();try{resolve(JSON.parse(out.replace(/^\uFEFF/,"")));}catch{reject(new Error("desktop_invalid_response: "+err.slice(0,300)));}});
    child.stdin.end(input);
  });
}
async function native(action,title,config={},guard={}) {
  const result=await execute("powershell.exe",["-NoProfile","-ExecutionPolicy","Bypass","-File",path.join(__dirname,"../windows/command.ps1")],JSON.stringify({action,title,timeoutMs:(config.uiTimeoutSeconds||15)*1000,inputIdleMs:(config.inputIdleSeconds??2)*1000,expectedInputTick:guard.inputTick,expectedOwnedCommand:guard.ownedCommand,requireComposer:guard.requireComposer}),(config.uiTimeoutSeconds||15)*3000);
  if(!result.ok)throw Object.assign(new Error(result.reason),{safeToRetry:result.safeToRetry,commandAttempted:result.commandAttempted,inputTick:result.inputTick,inputInCodex:result.inputInCodex,composerMatches:result.composerMatches});
  return result;
}
async function prepare(app,snapshot,config,{nativeImpl=native,wait=ms=>new Promise(resolve=>scheduleTimeout(resolve,ms)),beforeAction}={}) {
  await nativeImpl("wait-main",undefined,config);
  await beforeAction?.();
  await app.call("navigate_to_codex_page",{threadId:snapshot.thread.id});
  await nativeImpl("wait-target",snapshot.thread.title,config,{requireComposer:true});
  // Three observations, spaced by two seconds, are conservative initial
  // settings for Chromium hydration; both limits are user configurable.
  const attempts=config.composerRetryAttempts??3,intervalMs=(config.composerRetryIntervalSeconds??2)*1000;
  for(let attempt=1;attempt<=attempts;attempt++) {
    try {
      const selected=await nativeImpl("check-composer",snapshot.thread.title,config);
      if(selected.title!==snapshot.thread.title)throw new Error("selected_chat_changed");
      if(selected.hasDraft)throw new Error("draft_present");
      return {composerAttempts:attempt};
    } catch(error) {
      Object.assign(error,{safeToRetry:true,commandAttempted:false,composerAttempts:attempt});
      if(!["composer_not_unique","chat_document_unavailable","codex_renderer_unavailable"].includes(error.message)||attempt===attempts)throw error;
      await wait(intervalMs);
    }
  }
}
async function command(app,snapshot,config,action,options={}) {
  let prepared={},commandAttempted=false;
  try {
    await options.beforeAction?.();
    await (options.nativeImpl||native)("show",undefined,config);
    if(action==="resume") {
      await (options.nativeImpl||native)("wait-main",undefined,config);
      await options.beforeAction?.();
      await app.call("navigate_to_codex_page",{threadId:snapshot.thread.id});
      await (options.nativeImpl||native)("wait-target",snapshot.thread.title,config,{requireComposer:false});
    }
    else prepared=await prepare(app,snapshot,config,options);
    const attempting=async()=>{await options.onCommandAttempt?.();commandAttempted=true;};
    const result=action==="compact"?await compactUsingNative(snapshot.thread.title,config,options.nativeImpl||native,attempting):await resumeUsingNative(snapshot.thread.title,config,options.nativeImpl||native,options.wait,attempting);
    return {...result,...prepared};
  }catch(error){if(error.commandAttempted==null)error.commandAttempted=commandAttempted;if(error.commandAttempted===false)error.safeToRetry??=true;error.composerAttempts??=prepared.composerAttempts;throw error;}
}
async function resumeUsingNative(title,config,nativeImpl=native,wait=ms=>new Promise(resolve=>scheduleTimeout(resolve,ms)),onCommandAttempt) {
  const attempts=config.composerRetryAttempts??3,intervalMs=(config.composerRetryIntervalSeconds??2)*1000;
  for(let attempt=1;attempt<=attempts;attempt++) {
    try{await onCommandAttempt?.();return {...await nativeImpl("resume-goal",title,config),resumeAttempts:attempt};}
    catch(error){
      error.resumeAttempts=attempt;
      if(error.commandAttempted!==false||!error.safeToRetry||!["resume_button_not_unique","chat_document_unavailable"].includes(error.message)||attempt===attempts)throw error;
      await wait(intervalMs);
    }
  }
}
async function selectCompactUsingNative(title,config,receipt,nativeImpl=native,onCommandAttempt) {
  let attempted=false;
  try {
    if(!receipt?.menuOpened||receipt.inputTick==null||receipt.title!==title)throw Object.assign(new Error("compact_menu_receipt_invalid"),{safeToRetry:true,commandAttempted:false});
    await nativeImpl("compact-menu-state",title,config,{inputTick:receipt.inputTick});
    await onCommandAttempt?.();
    attempted=true;
    await nativeImpl("activate-compact-menu",title,config,{inputTick:receipt.inputTick});
    return {commandAttempted:true,method:"Win32+UIAutomation+SendMessageTimeout",action:"compact"};
  }catch(error){attempted=error.commandAttempted??attempted;Object.assign(error,{commandAttempted:attempted,safeToRetry:!attempted});throw error;}
}
async function compactUsingNative(title,config,nativeImpl=native,onCommandAttempt) {
  const receipt=await nativeImpl("open-compact-menu",title,config);
  try{return await selectCompactUsingNative(title,config,receipt,nativeImpl,onCommandAttempt);}
  catch(error){
    if(!error.commandAttempted)try{await nativeImpl("cancel-compact-menu",title,config,{inputTick:receipt.inputTick,ownedCommand:receipt.ownedCommand});error.safeToRetry=true;}catch(cleanup){error.safeToRetry=false;error.cleanupReason=cleanup.message;}
    throw error;
  }
}
module.exports={native,command,prepare,execute,compactUsingNative,selectCompactUsingNative,resumeUsingNative};
if(require.main===module)native("inspect").then(r=>console.log(JSON.stringify(r)),e=>{console.error(e.message);process.exitCode=1;});
