const fs=require('node:fs');
const path=require('node:path');
const crypto=require('node:crypto');
const {operateLeaseFile}=require('./lease-file.cjs');

const PHASES=new Set(['queued','waiting_retry','preparing_command','command_pending','testing','pause_pending','paused_owned','resume_pending','reconcile_pending','manual_review','not_restored','resolved','superseded']);
const TERMINAL_PHASES=new Set(['resolved','superseded']);
const REQUIRED=['stateSchemaVersion','writerVersion','jobKind','jobKey','sourceThreadId','goalEvidence','policyFingerprint','testFingerprint','phase','attemptIndex','roundIndex','nextAttemptAt','wakeOn','lastReason','commandReceipt','pauseReceipt','createdAt','updatedAt'];
const LEGACY_PHASES=new Set(['compact_unconfirmed','resume_unconfirmed']);
const OWNER_KEYS=['pid','createdAt','parentPid','executable'];
const now=()=>new Date().toISOString();
const digest=value=>crypto.createHash('sha256').update(String(value)).digest('hex');
function normalisePhase(phase){return LEGACY_PHASES.has(phase)?'reconcile_pending':phase;}
function taskFile(root,jobKey){return path.join(root,'tasks',digest(jobKey)+'.json');}
function leaseFile(root,scope){return path.join(root,'leases',digest(scope)+'.json');}
function validOwner(owner){return owner&&Number.isSafeInteger(owner.pid)&&owner.pid>0&&typeof owner.createdAt==='string'&&owner.createdAt.length>0&&Number.isSafeInteger(owner.parentPid)&&owner.parentPid>=0&&typeof owner.executable==='string'&&owner.executable.length>0;}
function sameOwner(a,b){return validOwner(a)&&validOwner(b)&&OWNER_KEYS.every(key=>a[key]===b[key]);}
function createTask(input={}){
 const createdAt=input.createdAt||now(),phase=normalisePhase(input.phase||'queued');
 if(!PHASES.has(phase))throw new Error('task_state_invalid_phase');
 if(typeof input.jobKind!=='string'||!input.jobKind)throw new Error('task_state_invalid_job_kind');
 if(typeof input.jobKey!=='string'||!input.jobKey)throw new Error('task_state_invalid_job_key');
 if(typeof input.sourceThreadId!=='string'||!input.sourceThreadId)throw new Error('task_state_invalid_source_thread');
 return {
  stateSchemaVersion:1,writerVersion:String(input.writerVersion||'gtam'),jobKind:input.jobKind,jobKey:input.jobKey,sourceThreadId:input.sourceThreadId,sourceProject:input.sourceProject||null,goalEvidence:input.goalEvidence||null,interruptionId:input.interruptionId||null,inspectionCycle:input.inspectionCycle||null,policyFingerprint:input.policyFingerprint||null,testFingerprint:input.testFingerprint||null,phase,attemptIndex:Number.isSafeInteger(input.attemptIndex)&&input.attemptIndex>=0?input.attemptIndex:0,roundIndex:Number.isSafeInteger(input.roundIndex)&&input.roundIndex>=0?input.roundIndex:0,nextAttemptAt:input.nextAttemptAt||null,wakeOn:input.wakeOn||null,lastReason:input.lastReason||null,commandReceipt:input.commandReceipt||null,pauseReceipt:input.pauseReceipt||null,createdAt,updatedAt:input.updatedAt||createdAt
 };
}
function mergeTask(existing,incoming){
 if(!existing)return createTask(incoming);
 const current=createTask(existing),next=createTask({...current,...incoming});
 const preserve=['phase','attemptIndex','roundIndex','nextAttemptAt','wakeOn','lastReason','commandReceipt','pauseReceipt','goalEvidence','interruptionId','inspectionCycle','policyFingerprint','testFingerprint'];
 for(const key of preserve)if(existing[key]!==undefined&&existing[key]!==null)next[key]=key==='phase'?normalisePhase(existing[key]):existing[key];
 if(TERMINAL_PHASES.has(current.phase)&&incoming.phase&&incoming.phase!==current.phase)next.phase=normalisePhase(incoming.phase);
 next.createdAt=existing.createdAt||next.createdAt;next.updatedAt=now();return next;
}
function validateTask(value){
 if(!value||typeof value!=='object'||Array.isArray(value))return 'task_state_invalid';
 for(const key of REQUIRED)if(!Object.hasOwn(value,key))return 'task_state_incomplete';
 if(value.stateSchemaVersion!==1)return 'task_state_unsupported_version';
 if(!PHASES.has(value.phase)||typeof value.jobKey!=='string'||typeof value.sourceThreadId!=='string'||!Number.isSafeInteger(value.attemptIndex)||value.attemptIndex<0||!Number.isSafeInteger(value.roundIndex)||value.roundIndex<0)return 'task_state_invalid';
 return null;
}
function readTask(file){
 try {const value=JSON.parse(fs.readFileSync(file,'utf8').replace(/^\uFEFF/u,'')),reason=validateTask(value);return reason?{kind:'unknown',file,reason}:value;}
 catch(error){if(error.code==='ENOENT')return {kind:'missing'};return {kind:'unknown',file,reason:'task_state_invalid'};}
}
// Windows readers may briefly keep a task or recovery file open. Keep the existing
// recovery write budget of two 20 ms waits and retry only the atomic rename.
function renameWithRetry(temp,file){
 const renameAttempts=3,renameIntervalMs=20;
 for(let attempt=1;;attempt++){
  try{return fs.renameSync(temp,file);}
  catch(error){
   if(!['EPERM','EBUSY'].includes(error.code)||attempt>=renameAttempts)throw error;
   Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,renameIntervalMs);
  }
 }
}
function publishTask(file,task,exclusive=false){
 const value=createTask(task);const directory=path.dirname(file);fs.mkdirSync(directory,{recursive:true});let temp;
 try {temp=path.join(directory,'.'+path.basename(file)+'.'+process.pid+'.'+crypto.randomUUID()+'.tmp');const fd=fs.openSync(temp,'wx',0o600);try{fs.writeFileSync(fd,JSON.stringify(value,null,2)+'\n','utf8');fs.fsyncSync(fd);}finally{fs.closeSync(fd);}if(exclusive)fs.linkSync(temp,file);else {renameWithRetry(temp,file);temp=null;}try{const dirFd=fs.openSync(directory,'r');try{fs.fsyncSync(dirFd);}finally{fs.closeSync(dirFd);}}catch{}return value;}
 finally {if(temp)try{fs.unlinkSync(temp);}catch{}}
}
function writeTask(file,task){return publishTask(file,task);}
function registerTask(file,task){
 const current=readTask(file);if(current.kind!=='missing')return current;
 // Publish complete bytes only if the name is absent; discovery never replaces an executor's record.
 try{return publishTask(file,task,true);}catch(error){if(error.code==='EEXIST')return readTask(file);throw error;}
}
function listTasks(root){
 const directory=path.join(root,'tasks');if(!fs.existsSync(directory))return [];return fs.readdirSync(directory,{withFileTypes:true}).filter(entry=>entry.isFile()&&entry.name.endsWith('.json')).map(entry=>readTask(path.join(directory,entry.name)));
}
function readLease(file){
 try {const value=JSON.parse(fs.readFileSync(file,'utf8').replace(/^\uFEFF/u,''));if(!validOwner(value.owner)||typeof value.nonce!=='string'||!value.nonce)return {kind:'unknown',file,reason:'lease_invalid'};return value;}
 catch(error){if(error.code==='ENOENT')return {kind:'missing'};return {kind:'unknown',file,reason:'lease_invalid'};}
}
async function defaultProbe(owner,timeoutMs=1000){
 try{process.kill(owner.pid,0);}catch(error){return error.code==='ESRCH'?{status:'dead',owner:null}:{status:'unknown'};}
 try {const {inspectOwner}=require('./control-owner.cjs');const result=await inspectOwner(owner.pid,undefined,timeoutMs);if(!result?.ok||!Array.isArray(result.chain)||!result.chain[0])return {status:'unknown'};const actual=result.chain[0];return sameOwner(owner,actual)?{status:'live',owner:actual}:{status:'dead',owner:actual};}
 catch{return {status:'unknown'};}
}
async function acquireLease(file,{owner,probe=defaultProbe,writerVersion='gtam'}={}){
 if(!validOwner(owner))throw new Error('lease_owner_identity_unavailable');
 const nonce=crypto.randomUUID(),record={stateSchemaVersion:1,writerVersion,nonce,owner,acquiredAt:now()};
 const current=readLease(file);if(current.kind==='unknown')return null;
 if(current.kind!=='missing'){const verdict=await probe(current.owner);if(verdict?.status!=='dead')return null;}
 let acquired;
 try{acquired=await operateLeaseFile(file,{operation:'acquire',record,expectedNonce:current.nonce||null,expectedOwner:current.owner||null});}
 catch(error){const saved=readLease(file);if(saved.nonce!==nonce||!sameOwner(saved.owner,owner))throw error;acquired=true;}
 if(!acquired)return null;
 return {nonce,owner,release:async expected=>{if(expected!==undefined&&!sameOwner(expected,owner))return false;return operateLeaseFile(file,{operation:'release',expectedNonce:nonce,expectedOwner:owner});}};
}
module.exports={renameWithRetry,PHASES,taskFile,createTask,mergeTask,readTask,writeTask,registerTask,listTasks,validateTask,leaseFile,acquireLease,readLease,validOwner,sameOwner,defaultProbe};
