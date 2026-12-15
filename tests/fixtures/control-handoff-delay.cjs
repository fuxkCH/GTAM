const controlOwner=require("../../lib/control-owner.cjs");
const fs=require('node:fs'),path=require('node:path');
const auditFile=path.join(process.env.COMPACT_TRIGGER_DATA,'control-handoff-audit.jsonl');
fs.appendFileSync(auditFile,JSON.stringify({at:new Date().toISOString(),pid:process.pid,event:'mcp_preload',standaloneChild:process.env.GTAM_STANDALONE_CHILD??null,appToolsPipePresent:Boolean(process.env.CODEX_APP_TOOLS_PIPE_PATH),threadPresent:Boolean(process.env.CODEX_THREAD_ID),home:process.env.CODEX_HOME})+'\n');
const originalInspect=controlOwner.inspectOwner;
controlOwner.inspectOwner=async(...args)=>{
 const start=Date.now();
 try{const value=await originalInspect(...args);fs.appendFileSync(auditFile,JSON.stringify({at:new Date().toISOString(),pid:process.pid,event:'inspect',targetPid:args[0],durationMs:Date.now()-start,ok:value.ok,head:value.chain?.[0]})+'\n');return value;}
 catch(error){fs.appendFileSync(auditFile,JSON.stringify({at:new Date().toISOString(),pid:process.pid,event:'inspect',targetPid:args[0],durationMs:Date.now()-start,ok:false,reason:error.message})+'\n');throw error;}
};
const original=controlOwner.createControlHandoff;
const delayMs=Number(process.env.GTAM_TEST_CONTROL_HANDOFF_DELAY_MS||0);
if(delayMs>0)controlOwner.createControlHandoff=async(...args)=>{
 await new Promise(resolve=>setTimeout(resolve,delayMs));
 const started=Date.now();
 try{
  const handoff=await original(...args);
  fs.appendFileSync(path.join(process.env.COMPACT_TRIGGER_DATA,'control-handoff-audit.jsonl'),JSON.stringify({at:new Date().toISOString(),pid:process.pid,durationMs:Date.now()-started,ok:true,serverPid:handoff.owner.serverPid})+'\n');
  return handoff;
 }catch(error){
  fs.appendFileSync(path.join(process.env.COMPACT_TRIGGER_DATA,'control-handoff-audit.jsonl'),JSON.stringify({at:new Date().toISOString(),pid:process.pid,durationMs:Date.now()-started,ok:false,reason:error.message})+'\n');
  throw error;
 }
};
