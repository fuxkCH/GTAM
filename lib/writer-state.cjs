const fs=require("node:fs"),path=require("node:path"),{randomUUID}=require("node:crypto");
const {acquireLease,validOwner,sameOwner,readLease,defaultProbe}=require("./task-state.cjs");
const {writeJson}=require("./recovery.cjs"),{inspectOwner}=require("./control-owner.cjs");
const {scheduleTimeout}=require("./thread-events.cjs");
const writerFile=root=>path.join(root,"writer.json");
const versionOK=value=>typeof value==="string"&&/^\d+\.\d+\.\d+$/u.test(value);
const probeWriterOwner=owner=>defaultProbe(owner,15000);
async function currentWriterOwner(pid=process.pid){const result=await inspectOwner(pid,undefined,15000);if(!result.ok||!validOwner(result.chain?.[0]))throw new Error("writer_owner_unknown");return result.chain[0];}
function readWriter(root){
 try{const file=writerFile(root);if(fs.lstatSync(file).isSymbolicLink())throw new Error();const state=JSON.parse(fs.readFileSync(file,"utf8").replace(/^\uFEFF/u,""));if(state.schemaVersion!==1||!["ready","draining"].includes(state.phase)||!versionOK(state.writerVersion)&&!(state.phase==="draining"&&state.writerVersion==="none")||typeof state.generation!=="string"||!state.generation)throw new Error();if(state.phase==="draining"&&(!validOwner(state.owner)||!versionOK(state.targetVersion)||typeof state.token!=="string"||!state.token))throw new Error();return state;}
 catch(error){if(error.code==="ENOENT")return null;throw new Error("writer_state_unknown");}
}
async function withGate(root,owner,action){
 const file=path.join(root,"leases","writer-gate.json");fs.mkdirSync(path.dirname(file),{recursive:true});let gate;
 // A short registration waits for release events, with the existing 15 s UI budget and three attempts.
 const deadline=performance.now()+15000;
 for(let attempt=0;attempt<3&&!gate;attempt++){
  let changed;const available=new Promise(resolve=>changed=resolve),watcher=fs.watch(path.dirname(file),(_,name)=>{if(String(name)===path.basename(file)&&!fs.existsSync(file))changed();});
  watcher.on("error",changed);let cancel;
  try{gate=await acquireLease(file,{owner});if(!gate){if(readLease(file).kind==="unknown")throw new Error("writer_gate_unknown");if(fs.existsSync(file))await Promise.race([available,new Promise(resolve=>cancel=scheduleTimeout(resolve,Math.max(1,Math.ceil(deadline-performance.now()))))]);}}
  finally{watcher.close();cancel?.();}
  if(performance.now()>=deadline&&!gate)break;
 }
 if(!gate)throw new Error("writer_gate_busy");
 try{return await action();}finally{await gate.release();}
}
function assertLegacyIdle(root){
 for(const name of ["monitor.lock","desktop.lock"]){let record;try{record=JSON.parse(fs.readFileSync(path.join(root,name),"utf8"));}catch(error){if(error.code==="ENOENT")continue;throw new Error("writer_legacy_unknown");}if(!Number.isSafeInteger(record?.pid)||record.pid<=0)throw new Error("writer_legacy_unknown");try{process.kill(record.pid,0);throw new Error("writer_legacy_active");}catch(error){if(error.code!=="ESRCH")throw error;}}
}
async function assertLegacyLeasesIdle(root,probe){
 const directory=path.join(root,"leases");if(!fs.existsSync(directory))return;
 for(const name of fs.readdirSync(directory).filter(name=>name!=="writer-gate.json")){
  const record=readLease(path.join(directory,name));if(record.kind)throw new Error("writer_legacy_unknown");const verdict=await probe(record.owner);if(verdict?.status==="live")throw new Error("writer_legacy_active");if(verdict?.status!=="dead")throw new Error("writer_legacy_unknown");
 }
}
async function retireEntries(root,probe){
 const directory=path.join(root,"writers");if(!fs.existsSync(directory))return;
 if(fs.lstatSync(directory).isSymbolicLink())throw new Error("writer_entries_unknown");
 for(const item of fs.readdirSync(directory,{withFileTypes:true})){
  if(!item.isFile()||!item.name.endsWith(".json"))throw new Error("writer_entries_unknown");
  const file=path.join(directory,item.name),record=readLease(file);if(record.kind||!versionOK(record.writerVersion))throw new Error("writer_entries_unknown");
  const verdict=await probe(record.owner);if(verdict?.status==="live")throw new Error("writer_entries_active");if(verdict?.status!=="dead")throw new Error("writer_entries_unknown");fs.unlinkSync(file);
 }
}
async function enterWriter(root,{owner,version,sourceRoot=path.resolve(__dirname,".."),probe=probeWriterOwner}={}){
 if(!versionOK(version))throw new Error("writer_version_invalid");
 return withGate(root,owner,async()=>{
  let state=readWriter(root);
  if(!state){assertLegacyIdle(root);await assertLegacyLeasesIdle(root,probe);await retireEntries(root,probe);state={schemaVersion:1,phase:"ready",writerVersion:version,generation:randomUUID()};writeJson(writerFile(root),state);}
  if(state.phase!=="ready")throw new Error("writer_draining");if(state.writerVersion!==version)throw new Error("writer_version_mismatch");
  const nonce=randomUUID(),file=path.join(root,"writers",nonce+".json"),record={owner,nonce,writerVersion:version,generation:state.generation,sourceRoot,enteredAt:new Date().toISOString()};writeJson(file,record);
  return {file,nonce,release:()=>withGate(root,owner,()=>{const current=readLease(file);if(current.kind||current.nonce!==nonce||!sameOwner(current.owner,owner))return false;fs.unlinkSync(file);return true;})};
 });
}
async function beginDrain(root,{owner,sourceVersion,targetVersion,sourceRoots=[],probe=probeWriterOwner}={}){
 if(sourceVersion!=="none"&&!versionOK(sourceVersion)||!versionOK(targetVersion))throw new Error("writer_version_invalid");
 return withGate(root,owner,async()=>{
  const state=readWriter(root);let previous=state;
  if(state&&state.writerVersion!==sourceVersion)throw new Error("writer_version_mismatch");
  if(state?.phase==="draining"){
   if(!sameOwner(state.owner,owner)&&(await probe(state.owner))?.status!=="dead")throw new Error("writer_transition_active");previous=state.previous||null;
  }
  const token=randomUUID();writeJson(writerFile(root),{schemaVersion:1,phase:"draining",writerVersion:sourceVersion,generation:state?.generation||randomUUID(),targetVersion,token,owner,previous,sourceRoots:[...new Set([...(state?.sourceRoots||[]),...sourceRoots])]});return {token,targetVersion};
 });
}
function assertTransition(root,{owner,token,targetVersion}){const state=readWriter(root);if(state?.phase!=="draining"||state.token!==token||!sameOwner(state.owner,owner)||state.targetVersion!==targetVersion)throw new Error("writer_transition_changed");return state;}
async function finishDrain(root,options){return withGate(root,options.owner,async()=>{const state=assertTransition(root,options);await retireEntries(root,options.probe||probeWriterOwner);writeJson(writerFile(root),{schemaVersion:1,phase:"ready",writerVersion:state.targetVersion,generation:randomUUID(),...(options.snapshot?{snapshot:options.snapshot}:{})});});}
async function cancelDrain(root,options){return withGate(root,options.owner,()=>{const state=assertTransition(root,options);if(state.previous)writeJson(writerFile(root),state.previous);else fs.unlinkSync(writerFile(root));});}
module.exports={enterWriter,beginDrain,finishDrain,cancelDrain,writerFile,currentWriterOwner,readWriter};
