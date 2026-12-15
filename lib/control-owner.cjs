const fs=require('node:fs'),path=require('node:path'),os=require('node:os');
const {execute}=require('./desktop.cjs');
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
function isControlDirectory(name){
 if(!name.startsWith('cot-'))return false;
 const id=name.slice(4);
 // A 16-byte ID in unpadded base64url has 22 characters and two bits in its final character.
 return uuid.test(id)||/^[A-Za-z0-9_-]{21}[AQgw]$/.test(id);
}
const samePath=(a,b)=>typeof a==='string'&&typeof b==='string'&&(process.platform==='win32'?path.resolve(a).toLowerCase()===path.resolve(b).toLowerCase():path.resolve(a)===path.resolve(b));
async function inspectOwner(pid,directory,timeoutMs){
 const result=await execute('powershell.exe',['-NoProfile','-ExecutionPolicy','Bypass','-File',path.join(__dirname,'../windows/control-owner.ps1')],JSON.stringify({pid,directory}),timeoutMs);
 if(!result.ok)throw new Error(result.reason);return result;
}
function markerAt(directory,parent){
 if(fs.lstatSync(directory).isSymbolicLink()||!samePath(path.dirname(fs.realpathSync(directory)),parent))throw new Error('control_owner_directory_changed');
 const file=path.join(directory,'owner.json'),stat=fs.lstatSync(file);
 // The descriptor contains only two process identities and paths, never chat data.
 if(!stat.isFile()||stat.isSymbolicLink()||stat.size>16384)throw new Error('control_owner_marker_changed');
 const saved=JSON.parse(fs.readFileSync(file,'utf8'));
 if(!Number.isSafeInteger(saved.pid)||saved.pid<=0||!uuid.test(saved.nonce))throw new Error('control_owner_marker_changed');
 return saved;
}
function validProcess(value){return Number.isSafeInteger(value?.pid)&&value.pid>0&&Number.isSafeInteger(value.parentPid)&&typeof value.createdAt==='string'&&typeof value.executable==='string'&&path.isAbsolute(value.executable);}
function sameProcess(a,b){return validProcess(a)&&b&&a.pid===b.pid&&a.parentPid===b.parentPid&&a.createdAt===b.createdAt&&samePath(a.executable,b.executable);}
function sameControlOwner(a,b){return a&&b&&['serverPid','gatewayPid','nonce'].every(key=>a[key]===b[key])&&['directory','socketPath','executable'].every(key=>samePath(a[key],b[key]));}
function inspectExactPublisher(publisher,inspect){
 return async(pid,directory,timeoutMs)=>{
  const actual=await inspect(pid,directory,timeoutMs);
  if(!sameProcess(publisher,actual.chain?.[0]))throw new Error('control_owner_unavailable');
  return actual;
 };
}
function matchingControl(saved,chain,home){
 const control=saved.control;if(control?.format!==1||!samePath(control.home,home)||saved.pid!==control.gateway?.pid)return false;
 const index=chain.findIndex(process=>sameProcess(control.server,process));
 return index>=0&&sameProcess(control.gateway,chain[index+1])&&control.server.parentPid===saved.pid;
}
async function registerControlOwner(server,{home,timeoutMs,parent=os.tmpdir()},{inspect=inspectOwner}={}){
 const base=fs.realpathSync(parent),directory=server.directory,saved=markerAt(directory,base);
 if(saved.pid!==process.pid||saved.control)throw new Error('control_owner_marker_changed');
 const actual=await inspect(server.pid,directory,timeoutMs);
 if(actual.directoryPrivate!==true)throw new Error('control_owner_directory_not_private');
 const [native,gateway]=actual.chain||[];
 if(native?.pid!==server.pid||!samePath(native.executable,server.executable)||native.parentPid!==process.pid||gateway?.pid!==process.pid||!samePath(gateway.executable,process.execPath))throw new Error('control_owner_process_mismatch');
 const current=markerAt(directory,base);if(current.pid!==saved.pid||current.nonce!==saved.nonce||current.control)throw new Error('control_owner_marker_changed');
 const file=path.join(directory,'owner.json'),fd=fs.openSync(file,'r+');
 try{fs.ftruncateSync(fd,0);fs.writeFileSync(fd,JSON.stringify({...saved,control:{format:1,home:fs.realpathSync(home),server:native,gateway}}));fs.fsyncSync(fd);}finally{fs.closeSync(fd);}
}
async function findControlOwner({home,timeoutMs,parent=os.tmpdir(),pid=process.pid},{inspect=inspectOwner}={}){
 const base=fs.realpathSync(parent),canonicalHome=fs.realpathSync(home),initial=await inspect(pid,undefined,timeoutMs),matches=[];
 if(initial.chain?.[0]?.pid!==pid)throw new Error('control_owner_unavailable');
 for(const name of fs.readdirSync(base)){
  if(!isControlDirectory(name))continue;
  const directory=path.join(base,name);
  try{
   const saved=markerAt(directory,base);if(!matchingControl(saved,initial.chain,canonicalHome))continue;
   const actual=await inspect(pid,directory,timeoutMs),current=markerAt(directory,base);
   if(actual.directoryPrivate!==true||!sameProcess(initial.chain[0],actual.chain?.[0])||current.nonce!==saved.nonce||!matchingControl(current,actual.chain,canonicalHome))continue;
   matches.push({directory,socketPath:path.join(directory,'server.sock'),executable:current.control.server.executable,serverPid:current.control.server.pid,gatewayPid:current.pid,nonce:current.nonce});
  }catch{/* Unrelated, changed or unverifiable records never authorize a connection or deletion. */}
 }
 if(matches.length!==1)throw new Error(matches.length?'control_owner_not_unique':'control_owner_unavailable');return matches[0];
}
async function createControlHandoff(settings,agent,{inspect=inspectOwner}={}){
 const pid=settings.pid??process.pid;
 const caller=await inspect(pid,undefined,settings.timeoutMs),publisher=caller.chain?.[0];
 if(!validProcess(publisher)||publisher.pid!==pid||!validProcess(agent))throw new Error('control_owner_unavailable');
 const owner=await findControlOwner({...settings,pid},{inspect:inspectExactPublisher(publisher,inspect)});
 return {publisher,agent,owner};
}
function publishers(handoff){
 const others=Array.isArray(handoff?.otherPublishers)?handoff.otherPublishers:[];
 return [handoff?.publisher,...others].filter(validProcess);
}
// A short-lived inventory MCP can publish after a chat MCP on the same Desktop.
// Keep only candidates here. The receiver must still verify the live process and its entire ancestry.
function retainPublishers(handoff,previous){
 if(!sameProcess(handoff.agent,previous?.agent)||!sameControlOwner(handoff.owner,previous?.owner))return;
 const others=publishers(previous).filter(candidate=>{
  if(candidate.pid===handoff.publisher.pid)return false;
  try{process.kill(candidate.pid,0);return true;}catch{return false;}
 });
 if(others.length)handoff.otherPublishers=others;
}
async function findStandaloneControlOwner({runtimeFile,pipe,pid=process.pid,...settings},{inspect=inspectOwner}={}){
 const read=()=>{try{return JSON.parse(fs.readFileSync(runtimeFile,'utf8'));}catch{throw new Error('control_owner_unavailable');}};
 const saved=read();
 const {publisher,agent,owner}=saved?.controlHandoff??{};
 if(!pipe||saved?.CODEX_APP_TOOLS_PIPE_PATH!==pipe||!validProcess(publisher)||!validProcess(agent))throw new Error('control_owner_unavailable');
 const receiver=await inspect(pid,undefined,settings.timeoutMs),[child,parent]=receiver.chain??[];
 if(child?.pid!==pid||child.parentPid!==agent?.pid||!sameProcess(agent,parent))throw new Error('control_owner_unavailable');
 for(const candidate of publishers(saved.controlHandoff)){
  let found;
  try{found=await findControlOwner({...settings,pid:candidate.pid},{inspect:inspectExactPublisher(candidate,inspect)});}
  catch(error){if(error.message==='control_owner_unavailable')continue;throw error;}
  const final=await inspect(pid,undefined,settings.timeoutMs);
  const current=read(),handoff=current?.controlHandoff;
  if(!sameControlOwner(owner,found)||!sameProcess(child,final.chain?.[0])||!sameProcess(agent,final.chain?.[1])||
     current?.CODEX_APP_TOOLS_PIPE_PATH!==pipe||current.CODEX_APP_TOOLS_CALLER_HOST_ID!==saved.CODEX_APP_TOOLS_CALLER_HOST_ID||
     current.CODEX_HOME!==saved.CODEX_HOME||!publishers(handoff).some(item=>sameProcess(candidate,item))||
     !sameProcess(agent,handoff?.agent)||!sameControlOwner(found,handoff?.owner))throw new Error('control_owner_unavailable');
  return found;
 }
 throw new Error('control_owner_unavailable');
}
module.exports={isControlDirectory,registerControlOwner,findControlOwner,createControlHandoff,retainPublishers,findStandaloneControlOwner,inspectOwner,sameControlOwner};
