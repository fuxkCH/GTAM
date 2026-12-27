const fs=require('node:fs');
const path=require('node:path');
const {DatabaseSync}=require('node:sqlite');

const terminalReasons=new Set(['thread_missing','thread_archived','goal_required','failure_too_old']);
function database(home,name){
 const file=path.join(home,name);
 if(!fs.existsSync(file))throw new Error('thread_metadata_unavailable');
 return new DatabaseSync(file,{readOnly:true});
}
function endedAt(value){
 if(typeof value==='number'&&Number.isFinite(value))return value<1e12?value*1000:value;
 if(typeof value!=='string'||!value.trim())return null;
 const parsed=Date.parse(value);
 return Number.isFinite(parsed)?parsed:null;
}
function readThreadIndex(home,{goalModeOnly=false}={}){
 let state,goals,history;
 try{
  state=database(home,'state_5.sqlite');
  const index=new Map(state.prepare('SELECT id,archived FROM threads').all().map(row=>[row.id,row]));
  if(goalModeOnly){
   goals=database(home,'goals_1.sqlite');
   for(const goal of goals.prepare('SELECT thread_id,status FROM thread_goals').all()){
    const row=index.get(goal.thread_id);
    if(row)row.goalStatus=goal.status;
   }
  }
  const file=path.join(home,'thread_history_1.sqlite');
  if(fs.existsSync(file)){
   history=new DatabaseSync(file,{readOnly:true});
   for(const turn of history.prepare('SELECT thread_id,turn_id,status,completed_at FROM thread_turns ORDER BY thread_id,rollout_ordinal DESC').iterate()){
    const row=index.get(turn.thread_id);
    if(row&&!row.lastTurn)row.lastTurn=turn;
   }
  }
  return index;
 }catch{return null;}
 finally{state?.close();goals?.close();history?.close();}
}
function threadEligibility(home,id,{turnId,snapshot,settings={},now=Date.now(),index,checkAge=false}={}){
 let state,goals,history;
 try{
  let row;
  if(index===null)return {eligible:false,reason:'thread_metadata_unavailable'};
  if(index)row=index.get(id);
  else{
   state=database(home,'state_5.sqlite');
   row=state.prepare('SELECT archived FROM threads WHERE id=?').get(id);
  }
  if(!row)return {eligible:false,reason:'thread_missing'};
  if(row.archived)return {eligible:false,reason:'thread_archived'};
  if(settings.goalModeOnly){
   let status=row.goalStatus;
   if(!index){
    goals=database(home,'goals_1.sqlite');
    status=goals.prepare('SELECT status FROM thread_goals WHERE thread_id=?').get(id)?.status;
   }
   if(!['active','blocked','paused'].includes(status))return {eligible:false,reason:'goal_required'};
  }
  if(snapshot?.thread?.status?.type==='active')return {eligible:true};
  if(Number.isSafeInteger(settings.maxFailureAgeDays)&&settings.maxFailureAgeDays>0&&(snapshot||turnId||checkAge)){
   const turn=snapshot?.turns?.[0];
   let stoppedAt=endedAt(turn?.completedAt);
   const target=turn?.id||turnId;
   if(stoppedAt===null&&target){
    history=database(home,'thread_history_1.sqlite');
    stoppedAt=endedAt(history.prepare('SELECT completed_at FROM thread_turns WHERE thread_id=? AND turn_id=?').get(id,target)?.completed_at);
   }
   if(!target&&checkAge&&!index&&!row.lastTurn&&fs.existsSync(path.join(home,'thread_history_1.sqlite'))){
    history=database(home,'thread_history_1.sqlite');
    row.lastTurn=history.prepare('SELECT turn_id,status,completed_at FROM thread_turns WHERE thread_id=? ORDER BY rollout_ordinal DESC LIMIT 1').get(id);
   }
   if(!target&&row.lastTurn){
    if(row.lastTurn.status==='inProgress')return {eligible:true};
    stoppedAt=endedAt(row.lastTurn.completed_at);
   }
   // Scans can defer the age check until the exact stopped turn is read.
   if(stoppedAt===null&&!snapshot&&!turnId)return {eligible:true};
   if(stoppedAt===null)return {eligible:false,reason:'stop_time_unavailable'};
   if(now-stoppedAt>settings.maxFailureAgeDays*86400000)return {eligible:false,reason:'failure_too_old',...(!target?{turnId:row.lastTurn?.turn_id}:{})};
  }
  return {eligible:true};
 }catch{return {eligible:false,reason:'thread_metadata_unavailable'};}
 finally{state?.close();goals?.close();history?.close();}
}
async function checkThreadScope(root,id,deps,options={},leased=false){
 const eligibility=await deps.threadEligibility?.(id,options);
 if(!eligibility||eligibility.eligible)return null;
 if(!terminalReasons.has(eligibility.reason))return {status:'evidence_pending',reason:eligibility.reason};
 const {listTasks,taskFile,createTask,writeTask,leaseFile}=require('./task-state.cjs');
 const {hash,readJson,writeJson}=require('./recovery.cjs');
 let lease;
 if(!leased&&deps.acquireSessionLease){
  try{lease=await deps.acquireSessionLease(leaseFile(root,id),{kind:'scope_check',sourceThreadId:id});}
  catch{return {status:'deferred',reason:'scope_check_busy'};}
  if(!lease)return {status:'busy',reason:'scope_check_busy'};
 }
 try{
  // Metadata may change while waiting for the writer.
  const current=await deps.threadEligibility(id,{...options,index:undefined});
  if(current.eligible)return null;
  if(!terminalReasons.has(current.reason))return {status:'evidence_pending',reason:current.reason};
  const turnId=current.turnId||options.snapshot?.turns?.[0]?.id||options.turnId;
  const matches=async record=>{
   if(current.reason!=='failure_too_old')return true;
   const sourceTurn=record.interruptionId||record.turnId||record.lastFailureId||record.jobKey?.split('\n')[1];
   if(sourceTurn===turnId)return true;
   if(!sourceTurn)return false;
   const source=await deps.threadEligibility(id,{settings:options.settings,now:options.now,turnId:sourceTurn});
   return source.reason==='failure_too_old';
  };
  const at=new Date(options.now??Date.now()).toISOString();
  for(const task of listTasks(root)){
   if(task.sourceThreadId!==id||!await matches(task)||['resolved','superseded'].includes(task.phase))continue;
   writeTask(taskFile(root,task.jobKey),createTask({...task,phase:'superseded',nextAttemptAt:null,wakeOn:null,lastReason:current.reason,updatedAt:at}));
  }
  const file=path.join(root,'state','connectivity',hash(id)+'.json'),connection=readJson(file);
  if(connection?.id===id&&await matches(connection)&&!(connection.status==='changed'&&connection.reason===current.reason)){
   writeJson(file,{...connection,status:'changed',reason:current.reason,nextAttemptAt:null,wakeOn:null,awaitingConnectivity:false,ownedPause:null,updatedAt:at});
  }
  const pendingFile=path.join(root,'pending',hash(id)+'.json'),pending=readJson(pendingFile);
  if(pending?.id===id&&await matches(pending))fs.rmSync(pendingFile,{force:true});
  const inspectionFile=path.join(root,'inspection',encodeURIComponent(id)+'.json'),inspection=readJson(inspectionFile);
  if(inspection&&inspection.status!=='changed')writeJson(inspectionFile,{...inspection,status:'changed',reason:current.reason,pauseReceipt:null,updatedAt:at});
  return {status:'changed',reason:current.reason};
 }finally{await lease?.release?.();}
}
module.exports={threadEligibility,readThreadIndex,checkThreadScope,endedAt};
