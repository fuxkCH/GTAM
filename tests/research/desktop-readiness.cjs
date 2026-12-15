const fs=require('node:fs'),path=require('node:path'),{spawn}=require('node:child_process'),readline=require('node:readline');
function readyGateway(rows){
 const states=new Map(),retiring=new Set();let ready,current;
 for(const row of rows){
  if(['native_process_started','bridge_started'].includes(row.event)){current=row.gatewayPid;states.clear();ready=undefined;}
  if(['desktop_input_ended','backend_closed','gateway_ended','gateway_failed','gateway_process_exit'].includes(row.event)){states.delete(row.gatewayPid);if(ready===row.gatewayPid)ready=undefined;}
  if(row.event!=='desktop_response'||row.ok!==true||current!=null&&row.gatewayPid!==current)continue;
  if(row.method==='windowsSandbox/setupStart'){retiring.add(row.gatewayPid);states.delete(row.gatewayPid);if(ready===row.gatewayPid)ready=undefined;}
  if(retiring.has(row.gatewayPid))continue;
  if(row.method==='experimentalFeature/enablement/set')states.set(row.gatewayPid,{threadList:false,mcpStatus:false});
  const state=states.get(row.gatewayPid);
  if(!state)continue;
  if(row.method==='thread/list')state.threadList=true;
  if(row.method==='mcpServerStatus/list')state.mcpStatus=true;
  if(row.method==='collaborationMode/list'||state.threadList&&state.mcpStatus)ready=row.gatewayPid;
 }
 return ready;
}
function auditRows(home){try{return fs.readFileSync(path.join(home,'gateway-audit.jsonl'),'utf8').trim().split(/\r?\n/).filter(Boolean).map(line=>JSON.parse(line));}catch{return [];}}
async function waitDesktopReady(home,timeoutMs){
 let watcher,timer;try{return await new Promise((resolve,reject)=>{
  const check=()=>{const pid=readyGateway(auditRows(home));if(pid)resolve(pid);};
  watcher=fs.watch(home,check);timer=setTimeout(()=>reject(new Error('desktop_initialization_timeout')),timeoutMs);check();
 });}finally{watcher?.close();clearTimeout(timer);}
}
async function watchOwner(identity,timeoutMs){
 const child=spawn('powershell.exe',['-NoProfile','-ExecutionPolicy','Bypass','-File',path.join(__dirname,'watch-owner.ps1')],{windowsHide:true,stdio:['pipe','pipe','pipe']});
 child.stderr.resume();const reader=readline.createInterface({input:child.stdout});
 const ended=new Promise(resolve=>{child.once('error',()=>resolve('owner_watch_failed'));child.once('close',()=>resolve('native_owner_process_exited'));});
 let timer;const ready=new Promise((resolve,reject)=>{reader.once('line',line=>{try{if(JSON.parse(line).ready!==true)throw new Error();resolve();}catch{reject(new Error('owner_watch_identity_changed'));}});timer=setTimeout(()=>reject(new Error('owner_watch_start_timeout')),timeoutMs);});
 child.stdin.end(JSON.stringify(identity));
 const close=async()=>{child.kill();await ended;reader.close();};
 try{await Promise.race([ready,ended.then(reason=>{throw new Error(reason);})]);}catch(error){await close();throw error;}finally{clearTimeout(timer);}
 return {ended,close};
}
module.exports={readyGateway,auditRows,waitDesktopReady,watchOwner};
