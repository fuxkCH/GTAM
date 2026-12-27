const fs=require('node:fs'),path=require('node:path');
const {hash,readJson,writeJson,classify,sameGoal,goalEvidence,matchesGoalEvidence,sourceFingerprint}=require('./recovery.cjs');
const {taskFile,createTask,readTask,writeTask,registerTask,leaseFile}=require('./task-state.cjs');
const {checkThreadScope}=require('./thread-eligibility.cjs');
const {retryDelaySeconds,deadlineAfter}=require('./exception-policy.cjs');

// Keep the existing one-second first service recovery delay for network failures too.
const FIRST_RECOVERY_DELAY_SECONDS=1;
const terminal=new Set(['recovered','changed','goal_changed']);
const statePath=(root,id)=>path.join(root,'state','connectivity',hash(id)+'.json');
function readConnectivityState(root,id,turnId){
 const file=statePath(root,id),state=readJson(file);
 if(state||fs.existsSync(file)||!turnId)return state;
 const jobKey=id+'\n'+turnId,legacy=readJson(path.join(root,'state',hash(jobKey)+'.json'));
 if(legacy?.status!=='changed'||legacy.reason!=='exception_recovery_context_changed')return null;
 return {...legacy,jobKey,lastFailureId:legacy.interruptionId};
}
function connectivityPending(root,id){
 const state=readJson(statePath(root,id));
 if(!state||terminal.has(state.status))return false;
 const task=readTask(taskFile(root,state.jobKey));
 return !['resolved','superseded'].includes(task.phase);
}
function isNetworkPolicy(event){return event?.status==='selected'&&['network','service'].includes(event.type)&&['backoff_iq','fixed_iq'].includes(event.action);}
function canRecheckContext(state,snapshot,goal,settings,event){
 if(state?.status!=='changed'||state.reason!=='exception_recovery_context_changed'||!settings.enabled)return false;
 const thread=snapshot.thread,policy=settings.exceptionPolicies?.[state.exceptionType];
 if(!policy?.enabled||!['backoff_iq','fixed_iq'].includes(policy.action)||!matchesGoalEvidence(state.goalBefore,goal))return false;
 const resumed=state.resumeReceipt?.confirmed===true&&state.resumeReceipt.goalId===goal.goal_id;
 if(thread.id!==state.id||thread.hostId!=='local'||thread.cwd!==state.sourceCwd||
    thread.status?.type==='active'&&!(goal.status==='active'&&resumed)||!thread.model||!thread.reasoningEffort)return false;
 if(snapshot.evidence&&snapshot.evidence.completeness!=='complete'||
    state.goalTestRunning&&!(resumed&&state.connectivityEvidence)||state.resumeDelivery==='unknown'||state.pauseAttempted)return false;
 if(goal.status==='blocked')return isNetworkPolicy(event)&&snapshot.turns?.[0]?.id===state.lastFailureId;
 if(goal.status==='active')return resumed&&Boolean(state.awaitingConnectivity||state.connectivityEvidence);
 const receipt=state.ownedPause;
 const pausedTurns=[state.pausedTurnId,state.baseline?.turnId,state.connectivityEvidence?.turnId,state.lastFailureId];
 return goal.status==='paused'&&receipt?.confirmed===true&&receipt.goalId===goal.goal_id&&
  !state.resumeAttempted&&pausedTurns.filter(Boolean).includes(snapshot.turns?.[0]?.id);
}
const marker=item=>hash(JSON.stringify(item));
function responseEvidence(snapshot,baseline){
 const turn=snapshot.turns?.[0];
 if(!turn||turn.error||turn.status==='failed'||turn.status==='interrupted')return null;
 const previous=new Set(turn.id===baseline.turnId?baseline.items:[]);
 const previousIds=new Set(turn.id===baseline.turnId?baseline.itemIds||[]:[]);
 const item=(turn.items||[]).find(value=>!previous.has(marker(value))&&(
  value.type==='agentMessage'&&typeof value.text==='string'&&value.text.trim()||
  value.id&&!previousIds.has(value.id)&&['commandExecution','mcpToolCall','dynamicToolCall','fileChange','webSearch','imageGeneration'].includes(value.type)
 ));
 return item?{turnId:turn.id,itemId:item.id||null,type:item.type}:null;
}

class ConnectivityRecovery{
 constructor(settings,root,deps){this.settings=settings;this.root=root;this.deps=deps;this.now=()=>deps.now?.()??Date.now();}
 async recover(snapshot,goal,options={}){
  const id=snapshot.thread.id,file=statePath(this.root,id),saved=readConnectivityState(this.root,id,snapshot.turns?.[0]?.id);
  if(fs.existsSync(file)&&!saved)return {status:'manual_review',reason:'connectivity_state_invalid'};
  const event=classify(snapshot,goal,this.settings,{stop:options.stop})?.exception;
  const selected=isNetworkPolicy(event);
  const recheckContext=options.retryGoalTest&&canRecheckContext(saved,snapshot,goal,this.settings,event);
  if(!saved&&!selected)return null;
  if(!goal&&!saved)return selected?{status:'no_match'}:null;
  if(options.requestFailed&&!options.retryGoalTest&&options.turnId!==snapshot.turns?.[0]?.id)return {status:'changed'};
  if(saved&&terminal.has(saved.status)&&!recheckContext){
   if(!selected)return !event&&snapshot.turns?.[0]?.id===saved.recoveredTurnId?{status:'duplicate'}:null;
   if(snapshot.turns[0].id===saved.lastFailureId)return saved.status==='recovered'?{status:'duplicate'}:null;
  }
  if(!saved&&goal.status!=='blocked')return {status:'no_match'};
  if(snapshot.thread.hostId!=='local')return {status:'manual_review',reason:'exception_goal_boundary_unverified'};
  const jobKey=saved&&(!terminal.has(saved.status)||recheckContext)?saved.jobKey:id+'\n'+snapshot.turns[0].id;
  const task=taskFile(this.root,jobKey);
  if(options.registerOnly){
   const registered=registerTask(task,createTask({jobKind:'exception_recovery',jobKey,sourceThreadId:id,sourceProject:snapshot.thread.cwd,goalEvidence:goalEvidence(goal),interruptionId:snapshot.turns?.[0]?.id,writerVersion:this.deps.writerVersion,nextAttemptAt:saved?.nextAttemptAt||new Date(this.now()).toISOString(),wakeOn:'scan'}));
   if(registered.kind==='unknown')return {status:'manual_review',reason:registered.reason};
   if(['resolved','superseded','manual_review'].includes(registered.phase)&&!(recheckContext&&registered.phase==='superseded'&&registered.lastReason==='exception_recovery_context_changed'))return {status:registered.phase==='resolved'?'duplicate':registered.phase==='superseded'?'changed':'manual_review',reason:registered.lastReason};
   return {status:'queued',jobKey,options:{...options,registerOnly:false,retryGoalTest:true}};
  }
  let lease;
  try{lease=await this.deps.acquireSessionLease?.(leaseFile(this.root,id),{id});}
  catch(error){return {status:'deferred',reason:error.message};}
  if(this.deps.acquireSessionLease&&!lease)return {status:'busy'};
  try{
   this.id=id;this.file=file;this.task=task;
   let excluded=await this.scope();if(excluded)return excluded;
   this.snapshot=await this.deps.read(id);this.goal=await this.deps.goal(id);
   this.state=readConnectivityState(this.root,id,this.snapshot.turns?.[0]?.id);
   excluded=await this.scope(this.snapshot);if(excluded)return excluded;
   this.taskRecord=readTask(task);
   if(this.taskRecord.kind==='unknown')return {status:'manual_review',reason:this.taskRecord.reason};
   if(this.taskRecord.phase==='resolved')return {status:'duplicate'};
   if(this.taskRecord.phase==='manual_review')return {status:'manual_review',reason:this.taskRecord.lastReason};
   if(this.snapshot.evidence&&this.snapshot.evidence.completeness!=='complete')return {status:'evidence_pending',reason:this.snapshot.evidence.reason};
   const current=await this.deps.config?.()||this.settings;
   this.settings=current;
   const currentEvent=classify(this.snapshot,this.goal,current)?.exception;
   const rechecking=options.retryGoalTest&&canRecheckContext(this.state,this.snapshot,this.goal,current,currentEvent)&&
    (this.taskRecord.phase!=='superseded'||this.taskRecord.lastReason==='exception_recovery_context_changed');
   if(this.taskRecord.phase==='superseded'&&!rechecking)return {status:'changed'};
   if(rechecking){
    if(this.goal.status==='active'||this.state.goalTestRunning){
     this.save('deferred',{reason:'exception_settings_changed',nextAttemptAt:this.state.nextAttemptAt||new Date(this.now()).toISOString(),wakeOn:'scan'},false);
    }else{
     const policy=current.exceptionPolicies[this.state.exceptionType];
     const delay=this.state.failures?retryDelaySeconds(policy,this.state.failures-1):FIRST_RECOVERY_DELAY_SECONDS;
     // Re-evaluate under the session lease and retain GTAM's confirmed pause and retry count.
     return this.save('waiting_retry',{
      sourceModel:this.snapshot.thread.model,sourceEffort:this.snapshot.thread.reasoningEffort,
      goalBefore:goalEvidence(this.goal),ownedPause:this.goal.status==='paused'?this.state.ownedPause:null,
      awaitingConnectivity:false,connectivityEvidence:null,pendingFailure:null,
      goalTest:null,goalTestSettingsFingerprint:null,goalTestRequestKey:null,
      resumeAttempted:false,resumeDelivery:'not_sent',reason:'exception_retry_wait',
      nextAttemptAt:new Date(deadlineAfter(this.now(),delay)).toISOString(),wakeOn:'deadline'
     });
    }
   }
   if(!this.state||terminal.has(this.state.status)){
    if(!isNetworkPolicy(currentEvent)||this.goal?.status!=='blocked')return {status:'changed'};
    if(this.snapshot.thread.id!==id||this.snapshot.thread.hostId!=='local')return {status:'changed'};
    if(this.snapshot.turns[0].id!==snapshot.turns[0].id)return {status:'changed'};
    if(!goal||!sameGoal(goal,this.goal))return {status:'goal_changed'};
    const previous=this.state,policy=this.settings.exceptionPolicies[currentEvent.type];
    let failures=0,start=this.now();
    if(previous?.status==='recovered'&&matchesGoalEvidence(previous.goalBefore,this.goal)){
     const ended=this.snapshot.turns[0].completedAt;
     const failedAt=typeof ended==='number'?Math.round(ended*1000):this.now();
     if(failedAt>=previous.recoveredAt&&failedAt<deadlineAfter(previous.recoveredAt,policy.retry.intervalSeconds??policy.retry.initialSeconds)){
      failures=(previous.failures||0)+1;start=Math.min(this.now(),failedAt);
     }
    }
    this.state={
     id,jobKey,flow:'connectivity',
     interruptionId:this.snapshot.turns[0].id,
     lastFailureId:this.snapshot.turns[0].id,
     goalBefore:goalEvidence(this.goal),
     sourceCwd:this.snapshot.thread.cwd,
     sourceModel:this.snapshot.thread.model,
     sourceEffort:this.snapshot.thread.reasoningEffort,
     exceptionType:currentEvent.type,
     exceptionPolicyFingerprint:currentEvent.fingerprint,
     failures,policyAttemptIndex:0,roundIndex:0
    };
    const legacy=readJson(path.join(this.root,'state',hash(jobKey)+'.json'));
    const oldReceipt=this.taskRecord.pauseReceipt||legacy;
    if(oldReceipt?.resumeAttempted&&oldReceipt.resumeDelivery!=='not_sent'){
     return this.save('resume_unconfirmed',{
      reason:'resume_delivery_unknown',resumeAttempted:true,resumeDelivery:'unknown',
      baseline:{
       turnId:this.snapshot.turns[0].id,
       items:(this.snapshot.turns[0].items||[]).map(marker),
       itemIds:(this.snapshot.turns[0].items||[]).map(item=>item.id).filter(Boolean)
      },
      awaitingConnectivity:true,
      connectivityDeadline:new Date(deadlineAfter(this.now(),this.settings.goalTest.timeoutSeconds)).toISOString(),
      nextAttemptAt:null,wakeOn:'source_event'
     });
    }
    return this.save('waiting_retry',{reason:'exception_retry_wait',nextAttemptAt:new Date(deadlineAfter(start,failures?retryDelaySeconds(policy,failures-1):FIRST_RECOVERY_DELAY_SECONDS)).toISOString()});
   }
   if(!matchesGoalEvidence(this.state.goalBefore,this.goal))return this.save('goal_changed',{reason:'goal_changed',nextAttemptAt:null});
   if(this.contextChanged(this.snapshot))return this.save('changed',{reason:'exception_recovery_context_changed',nextAttemptAt:null});
   if(this.goal.status==='paused'&&!this.state.ownedPause)return this.save('goal_changed',{reason:'manual_pause_or_unknown_owner',nextAttemptAt:null});
   const policy=current.exceptionPolicies?.[this.state.exceptionType];
   if(!current.enabled||!policy?.enabled)return this.save('deferred',{reason:'policy_disabled',nextAttemptAt:null,wakeOn:'settings'});
   if(currentEvent&&!isNetworkPolicy(currentEvent)||!['backoff_iq','fixed_iq'].includes(policy.action)){
    this.save('changed',{reason:'exception_category_changed',nextAttemptAt:null});
    return null;
   }
   if(this.goal.token_budget!=null&&this.goal.tokens_used>=this.goal.token_budget&&this.goal.status!=='complete')return this.save('deferred',{reason:'goal_budget_exhausted',nextAttemptAt:null,wakeOn:'settings'});
   this.settings=current;this.policy=policy;
   if(this.modelChanged(this.snapshot)){
    if(this.state.goalTestRunning)return await this.test();
    if(!this.snapshot.thread.model||!this.snapshot.thread.reasoningEffort)return this.poll('deferred','target_model_settings_unavailable');
    this.refreshModel(this.snapshot);
   }
   if(this.state.pauseAttempted&&!this.state.ownedPause&&this.goal.status!=='blocked'&&this.goal.status!=='complete')return this.save('pause_unconfirmed',{nextAttemptAt:null,wakeOn:'source_event'});
   if(this.state.pendingFailure)return await this.failure(this.state.pendingFailure.status,this.state.pendingFailure.reason);
   if(this.state.resumeAttempted&&this.state.resumeDelivery==='unknown'){
    if(['active','complete'].includes(this.goal.status))this.save('connectivity_pending',{resumeDelivery:'observed'});
    else if(isNetworkPolicy(currentEvent)&&this.snapshot.turns[0].id!==this.state.baseline?.turnId)return await this.failure('waiting_retry','connectivity_failed');
    else return this.save('resume_unconfirmed',{nextAttemptAt:null,wakeOn:'source_event'});
   }
   if(this.state.awaitingConnectivity)return await this.observe(currentEvent);
   if(this.state.connectivityEvidence&&this.goal.status==='blocked')return await this.failure('waiting_retry','connectivity_failed');
   if(this.state.connectivityEvidence)return await this.test();
   if(this.state.nextAttemptAt&&Date.parse(this.state.nextAttemptAt)>this.now())return {status:'waiting_retry',nextAttemptAt:this.state.nextAttemptAt};
   return await this.resume(currentEvent);
  }finally{await lease?.release?.();}
 }
 scope(snapshot){return checkThreadScope(this.root,this.id,this.deps,{snapshot,settings:this.settings,now:this.now()},true);}
 save(status,extra={},publish=true){
  const state=this.state={
   ...this.state,status,sourceTitle:this.snapshot.thread.title,
   goalTestExpectedAnswer:String(this.settings.goalTest.expectedAnswer),
   scanIntervalSeconds:this.settings.scanIntervalSeconds,
   ...extra,updatedAt:new Date(this.now()).toISOString()
  };
  writeJson(this.file,state);
  let phase='waiting_retry';
  if(terminal.has(status))phase=status==='recovered'?'resolved':'superseded';
  else if(status==='goal_test_running')phase='testing';
  else if(['resume_unconfirmed','pause_unconfirmed'].includes(status))phase='reconcile_pending';
  this.taskRecord=writeTask(this.task,createTask({
   createdAt:this.taskRecord?.createdAt,writerVersion:this.deps.writerVersion,
   jobKind:'exception_recovery',jobKey:state.jobKey,
   sourceThreadId:this.id,sourceProject:state.sourceCwd,
   goalEvidence:state.goalBefore,interruptionId:state.interruptionId,
   policyFingerprint:state.exceptionPolicyFingerprint,
   testFingerprint:hash(JSON.stringify(this.settings.goalTest)),
   phase,attemptIndex:state.policyAttemptIndex,roundIndex:state.roundIndex,
   nextAttemptAt:state.nextAttemptAt,wakeOn:state.wakeOn||'deadline',
   lastReason:state.reason,commandReceipt:state.resumeReceipt,
   pauseReceipt:{...state.ownedPause,resumeAttempted:state.resumeAttempted,resumeDelivery:state.resumeDelivery}
  }));
  this.deps.log(state);
  if(publish)try{this.deps.report?.(state,this.snapshot.thread);}
  catch(error){this.deps.log({event:'result_report_failed',id:this.id,reason:error.message});}
  return {status,...extra};
 }
 poll(status,reason){return this.save(status,{reason,nextAttemptAt:new Date(deadlineAfter(this.now(),this.settings.uiTimeoutSeconds)).toISOString(),wakeOn:'deadline'});}
 contextChanged(snapshot){
  const thread=snapshot.thread;
  return thread.id!==this.id||thread.hostId!=='local'||thread.cwd!==this.state.sourceCwd;
 }
 modelChanged(snapshot){return snapshot.thread.model!==this.state.sourceModel||snapshot.thread.reasoningEffort!==this.state.sourceEffort;}
 refreshModel(snapshot){
  return this.save('deferred',{
   sourceModel:snapshot.thread.model,sourceEffort:snapshot.thread.reasoningEffort,
   goalTest:null,goalTestSettingsFingerprint:null,goalTestRequestKey:null,pendingFailure:null,
   reason:'exception_settings_changed',nextAttemptAt:this.state.nextAttemptAt||new Date(this.now()).toISOString(),wakeOn:'scan'
  },false);
 }
 async pause(){
  const excluded=await this.scope();if(excluded){this.excluded=excluded;return false;}
  const snapshot=await this.deps.read(this.id),goal=await this.deps.goal(this.id);
  if(snapshot.evidence&&snapshot.evidence.completeness!=='complete')return false;
  if(this.contextChanged(snapshot))return false;
  if(this.modelChanged(snapshot))return false;
  if(!matchesGoalEvidence(this.state.goalBefore,goal))return false;
  if(goal.status!=='active')return ['blocked','complete'].includes(goal.status)||goal.status==='paused'&&!!this.state.ownedPause;
  if(typeof this.deps.pauseGoal!=='function')return false;
  try{
   const receipt=await this.deps.pauseGoal(snapshot,this.settings,{expectedGoal:goal,onCommandAttempt:async()=>{
    const fresh=await this.deps.read(this.id),target=await this.deps.goal(this.id);
    if(fresh.evidence&&fresh.evidence.completeness!=='complete'||this.contextChanged(fresh)||this.modelChanged(fresh)||!sameGoal(goal,target)||target.status!=='active')throw Object.assign(new Error('exception_recovery_context_changed'),{commandAttempted:false,safeToRetry:true});
    this.save('pause_pending',{pauseAttempted:true},false);
   }});
   const after=await this.deps.goal(this.id);
   if(receipt?.confirmed!==true||receipt.goalId!==goal.goal_id||!sameGoal(goal,after)||after.status!=='paused')return false;
   this.save('paused_owned',{ownedPause:receipt,pausedTurnId:snapshot.turns?.[0]?.id,pauseAttempted:false},false);this.goal=after;return true;
  }catch(error){if(error.scopeResult){this.excluded=error.scopeResult;return false;}this.save(error.commandAttempted===false?'deferred':'pause_unconfirmed',{reason:error.message,nextAttemptAt:null,wakeOn:'scan'},false);return false;}
 }
 async failure(status,reason){
  this.save(this.state.status,{pendingFailure:{status,reason}},false);
  if(!await this.pause())return this.excluded||this.poll(this.state.pauseAttempted?'pause_unconfirmed':'deferred',this.state.reason||'goal_pause_unconfirmed');
  const failures=(this.state.failures||0)+1;
  return this.save(status,{reason,failures,serviceFailures:failures,awaitingConnectivity:false,connectivityEvidence:null,pendingFailure:null,pauseAttempted:false,resumeAttempted:false,resumeDelivery:'not_sent',nextAttemptAt:new Date(deadlineAfter(this.now(),retryDelaySeconds(this.policy,failures-1))).toISOString(),wakeOn:'deadline'});
 }
 async resume(event){
  const owned=this.goal.status==='paused'&&this.state.ownedPause;
  if(!owned&&(!isNetworkPolicy(event)||this.goal.status!=='blocked'))return this.save('changed',{reason:'exception_recovery_context_changed',nextAttemptAt:null});
  const policyType=owned?this.state.exceptionType:event.type,policy=this.settings.exceptionPolicies[policyType];
  if(!policy?.enabled)return this.save('deferred',{reason:'policy_disabled',nextAttemptAt:null});
  const original=this.snapshot.turns?.[0],fingerprint=hash(JSON.stringify(policy));
  const attempts=this.state.policyAttemptIndex||0,exhausted=attempts>=policy.retry.maxAttempts;
  this.policy=policy;
  this.save('resume_pending',{exceptionType:policyType,exceptionPolicyFingerprint:fingerprint,lastFailureId:original.id,baseline:{turnId:original.id,items:(original.items||[]).map(marker),itemIds:(original.items||[]).map(item=>item.id).filter(Boolean)},awaitingConnectivity:true,connectivityEvidence:null,goalTest:null,resumeAttempted:false,resumeDelivery:'not_sent',connectivityDeadline:new Date(deadlineAfter(this.now(),this.settings.goalTest.timeoutSeconds)).toISOString(),policyAttemptIndex:exhausted?1:attempts+1,roundIndex:(this.state.roundIndex||0)+(exhausted?1:0),nextAttemptAt:this.state.nextAttemptAt||new Date(this.now()).toISOString(),wakeOn:'deadline'},false);
  const proof={kind:'connectivity',sourceThreadId:this.id,sourceFingerprint:sourceFingerprint(this.snapshot),goal:goalEvidence(this.goal),interruptionId:original.id,policyType,policyFingerprint:fingerprint,pauseReceipt:this.state.ownedPause,dueAt:this.state.nextAttemptAt};
  try{
   const receipt=await this.deps.resumeConnectivity(this.snapshot,this.settings,{expectedGoal:this.goal,proof,onCommandAttempt:info=>this.save('resume_pending',{resumeAttempted:true,resumeDelivery:'unknown',resumeAttemptedChannel:info?.channel,ownedPause:null},false)});
   if(receipt?.confirmed!==true||receipt.goalId!==this.goal.goal_id)throw Object.assign(new Error('conditional_goal_receipt_unconfirmed'),{commandAttempted:true});
   this.save('connectivity_pending',{resumeReceipt:receipt,resumeAttempted:true,resumeDelivery:'acknowledged',resumeChannel:receipt.channel,ownedPause:null},false);
   return this.poll('connectivity_pending','connectivity_waiting');
  }catch(error){
   if(error.scopeResult)return error.scopeResult;
   if(error.commandAttempted===false&&error.safeToRetry){this.save('deferred',{resumeDelivery:'not_sent',awaitingConnectivity:false,ownedPause:proof.pauseReceipt||null},false);return this.poll('deferred',error.message);}
   return this.save('resume_unconfirmed',{reason:error.message,resumeDelivery:'unknown',nextAttemptAt:null,wakeOn:'source_event'});
  }
 }
 async observe(event){
  const newFailure=isNetworkPolicy(event)&&this.snapshot.turns[0].id!==this.state.baseline.turnId;
  if(newFailure||this.goal.status==='blocked')return await this.failure('waiting_retry','connectivity_failed');
  const evidence=responseEvidence(this.snapshot,this.state.baseline);
  if(evidence){this.save('connectivity_confirmed',{awaitingConnectivity:false,connectivityEvidence:{...evidence,at:this.now()},nextAttemptAt:null,reason:null},false);return await this.test();}
  if(Date.parse(this.state.connectivityDeadline)<=this.now())return await this.failure('waiting_retry','connectivity_timeout');
  return this.poll('connectivity_pending','connectivity_waiting');
 }
 async test(){
  const excluded=await this.scope(this.snapshot);if(excluded)return excluded;
  if(this.state.nextAttemptAt&&Date.parse(this.state.nextAttemptAt)>this.now())return {status:'deferred',reason:this.state.reason,nextAttemptAt:this.state.nextAttemptAt};
  const settingsFingerprint=hash(JSON.stringify(this.settings.goalTest));
  if(this.state.goalTest?.passed&&this.state.goalTestSettingsFingerprint===settingsFingerprint)return await this.finishTest(this.state.goalTest);
  let lease,result;
  const continuing=this.state.goalTestSettingsFingerprint===settingsFingerprint&&Boolean(this.state.goalTestRunning||this.state.status==='goal_test_running');
  const existing=continuing?this.state.goalTestRunning:undefined;
  const target=existing?{...this.snapshot,thread:{...this.snapshot.thread,model:this.state.sourceModel,reasoningEffort:this.state.sourceEffort}}:this.snapshot;
  let attempt=continuing?this.state.goalTestAttempt:(this.state.goalTestAttempt||0)+1;
  const makeRequestKey=()=>hash(JSON.stringify({id:this.id,jobKey:this.state.jobKey,attempt,settings:this.settings.goalTest}));
  let requestKey=continuing?this.state.goalTestRequestKey:makeRequestKey();
  try{
   lease=await this.deps.acquireModelTestLease?.({existing,sourceThreadId:this.id,requestKey,retryCreation:!existing?.threadId});
   if(this.deps.acquireModelTestLease&&!lease)return this.poll('deferred','model_test_busy');
  }catch(error){return this.poll('deferred',error.message||'model_test_busy');}
  try{
   const excluded=await this.scope(this.snapshot);if(excluded)return excluded;
   if(lease?.retryCreation){attempt++;requestKey=makeRequestKey();}
   this.save('goal_test_running',{goalTestAttempt:attempt,goalTestSettingsFingerprint:settingsFingerprint,goalTestRequestKey:requestKey,goalTestRunning:existing||null,nextAttemptAt:null,reason:null},false);
   result=await this.deps.goalTest(target,this.settings.goalTest,{existing,requestKey,onCreated:info=>this.save('goal_test_running',{goalTestRunning:info},false)});
   if(result.passed&&this.deps.validateGoalTestResult&&!this.deps.validateGoalTestResult(result,target,this.settings.goalTest))result={...result,passed:false,reason:'test_result_not_committed'};
  }catch(error){result={passed:false,reason:error.message||'goal_test_unavailable',lifecycle:this.state.goalTestRunning?'timeout_unknown':'completed'};}
  finally{await lease?.release?.();}
  const afterScope=await this.scope();if(afterScope)return afterScope;
  this.save(result.passed?'goal_test_passed':'goal_test_failed',{goalTest:result,goalTestRunning:result.lifecycle==='timeout_unknown'?this.state.goalTestRunning:null,pendingFailure:result.passed?null:{status:'goal_test_failed',reason:result.reason||'test_no_reply'}},false);
  return await this.finishTest(result);
 }
 async finishTest(result){
  const excluded=await this.scope();if(excluded)return excluded;
  const current=await this.deps.goal(this.id),snapshot=await this.deps.read(this.id);
  if(snapshot.evidence&&snapshot.evidence.completeness!=='complete')return this.poll('evidence_pending',snapshot.evidence.reason||'source_evidence_incomplete');
  if(!matchesGoalEvidence(this.state.goalBefore,current))return this.save('goal_changed',{reason:'goal_changed',nextAttemptAt:null});
  if(this.contextChanged(snapshot))return this.save('changed',{reason:'exception_recovery_context_changed',nextAttemptAt:null});
  if(current.status==='paused'&&!this.state.ownedPause)return this.save('goal_changed',{reason:'manual_pause_or_unknown_owner',nextAttemptAt:null});
  if(this.modelChanged(snapshot)){
   this.snapshot=snapshot;this.goal=current;
   if(this.state.goalTestRunning)return this.poll('goal_test_running','exception_settings_changed');
   if(!snapshot.thread.model||!snapshot.thread.reasoningEffort)return this.poll('deferred','target_model_settings_unavailable');
   return this.refreshModel(snapshot);
  }
  const preferences=await this.deps.config?.()||this.settings;
  if(!preferences.enabled||!preferences.exceptionPolicies?.[this.state.exceptionType]?.enabled)return this.save('deferred',{reason:'policy_disabled',nextAttemptAt:null,wakeOn:'settings'});
  if(hash(JSON.stringify(preferences.goalTest))!==hash(JSON.stringify(this.settings.goalTest)))return await this.failure('deferred','exception_settings_changed');
  if(!result.passed)return await this.failure('goal_test_failed',result.reason||'test_no_reply');
  if(!['active','complete'].includes(current.status))return await this.failure('waiting_retry','connectivity_failed');
  fs.rmSync(path.join(this.root,'pending',hash(this.id)+'.json'),{force:true});
  return this.save('recovered',{goalStatus:current.status,goalId:current.goal_id,goalAfter:goalEvidence(current),recoveredAt:this.now(),recoveredTurnId:snapshot.turns?.[0]?.id,reason:null,nextAttemptAt:null,wakeOn:null});
 }
}
module.exports={ConnectivityRecovery,connectivityPending,statePath,isNetworkPolicy,responseEvidence};
