const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const {defaultTest}=require("./goal-test.cjs");
const {Worker}=require("node:worker_threads");
const {isExpectedCompact}=require("./compact-observation.cjs");
const {scheduleTimeout}=require("./thread-events.cjs");
const {renameWithRetry,taskFile,leaseFile,createTask,readTask,writeTask,registerTask}=require("./task-state.cjs");
const {checkThreadScope}=require('./thread-eligibility.cjs');
const {selectPolicy,retryDelaySeconds,deadlineAfter}=require("./exception-policy.cjs");

const defaults = {enabled:false,stopHookEnabled:false,postModelRequestHookEnabled:false,scanEnabled:true,scanIntervalSeconds:300,maxFailureAgeDays:30,goalModeOnly:true,matchMode:"contains",caseSensitive:false,triggerPatterns:[],resumeGoalAfterCompact:true,waitForIdleSeconds:30,completionTimeoutSeconds:180,compactObservationSeconds:30,uiTimeoutSeconds:15,composerRetryAttempts:5,composerRetryIntervalSeconds:2,goalTest:defaultTest};
const hash = value=>crypto.createHash("sha256").update(String(value)).digest("hex");
const COMPACT_MAX_RETRIES=3;
const COMPACT_MAX_ATTEMPTS=COMPACT_MAX_RETRIES+1;
// 首次确认服务故障后等待 1 秒，连续失败从用户设定的间隔开始倍增。
const SERVICE_FIRST_TEST_DELAY_SECONDS=1;
const retryableTestReasons=new Set(['test_answer_incorrect','test_no_reply','test_turn_failed','test_timeout']);
const canRetryTest=result=>result?.passed===false&&retryableTestReasons.has(result.reason)&&!['test_used_tools','test_chat_not_owned'].includes(result.cleanupError);
function compactAttemptsOf(state){
  if(!state)return 0;
  if(Object.hasOwn(state,'compactAttemptCount'))return Number.isSafeInteger(state.compactAttemptCount)&&state.compactAttemptCount>=0?state.compactAttemptCount:null;
  if(state.commandAttempted===true||state.compactionTurnId||state.compactChannel||state.compactAttemptedChannel||['preparing_command','command_pending','compact_started','compact_observed','compacted','compact_failed','compact_unconfirmed'].includes(state.status))return null;
  return 0;
}
function matchBatches(text,batches,{validateOnly=false}={}) {
  const result=[],regex=[];
  for(const [name,config] of Object.entries(batches)){
    if(config.matchMode==='regex')regex.push({name,patterns:config.triggerPatterns,flags:config.caseSensitive?'u':'iu'});
    else result.push([name,!validateOnly&&config.triggerPatterns.some(pattern=>pattern&&(config.caseSensitive?text.includes(pattern):text.toLowerCase().includes(pattern.toLowerCase())))?'match':'no_match']);
  }
  if(regex.length){
    const signal=new SharedArrayBuffer((regex.length+1)*4),state=new Int32Array(signal),started=Date.now();
    const worker=new Worker(require.resolve('./regex-worker.cjs'),{workerData:{text,batches:regex,signal,validateOnly}});worker.on('error',()=>{});
    // One inherited 250 ms budget for the whole batch, including worker startup.
    Atomics.wait(state,0,0,Math.max(0,250-(Date.now()-started)));
    for(let index=0;index<regex.length;index++)result.push([regex[index].name,['timeout','match','no_match','invalid'][Atomics.load(state,index+1)]]);
    worker.terminate().catch(()=>{});
  }
  return Object.fromEntries(result);
}
function matches(text,config) {return matchBatches(text,{context:config}).context==='match';}
function requestMessages(error,nested){return [typeof error==='string'?error:error?.message,nested?.message].filter(message=>typeof message==='string');}
function httpStatus(error,nested){
 for(const source of [error,nested]){
  const status=source?.httpStatus??source?.httpStatusCode??source?.statusCode??source?.status_code??source?.http_status_code??source?.http_status??source?.status;
  if(/^[1-5]\d\d$/u.test(String(status)))return Number(status);
 }
 // Only the request error is eligible for implicit matching. Chat text still needs a configured rule.
 for(const message of requestMessages(error,nested)){
  const status=message.match(/^\s*([45]\d\d)\s*$/u)||message.match(/\b(?:HTTP(?:\/\d(?:\.\d)?)?|unexpected status(?: code)?)[:\s]+([45]\d\d)\b/iu)||message.match(/\b(401)\s+unauthorized\b|\b(403)\s+forbidden\b|\b(408)\s+request timeout\b|\b(429)\s+too many requests\b|\b(502)\s+bad gateway\b|\b(503)\s+service unavailable\b|\b(504)\s+gateway timeout\b/iu);
  if(status)return Number(status.slice(1).find(Boolean));
 }
}
const authenticationReasons=[
 /\binvalid[ _-]+api[ _-]+key\b|\bincorrect api key\b|\bapi key is (?:invalid|incorrect)\b|密钥无效|密鑰無效/iu,
 /\binvalid credentials\b|\bauthentication (?:failed|token expired)\b|\b(?:login|access|bearer) token (?:is )?(?:expired|invalid)\b|登录已过期|登入已過期|令牌已过期|令牌已過期/iu,
 /\bpermission[ _-]+denied\b|\binsufficient permissions\b|\bdoes not have access to (?:this |the )?model\b|\bnot authorized to access (?:this |the )?model\b|权限不足|權限不足/iu,
 /\binsufficient[ _-]+quota\b|\bquota[ _-]+exceeded\b|\bbilling hard limit\b|\bcredit balance is too low\b|\binsufficient balance\b|\bno remaining credits\b|余额不足|餘額不足|额度已耗尽|額度已耗盡/iu
];
function exceptionDecision(error,text,config){
 let encoded;try{encoded=JSON.parse(typeof error==='string'?error:error?.message);}catch{}
 const nested=error?.error??encoded?.error??encoded;
 const facts={errorCode:error?.code??error?.errorCode??nested?.code??nested?.errorCode,httpStatus:httpStatus(error,nested)},policies=config.exceptionPolicies;
 const named=selectPolicy({errorCode:facts.errorCode},policies);
 if(named.status!=='no_match')return named;
 const messages=requestMessages(error,nested);
 const authentication=authenticationReasons.some(pattern=>messages.some(message=>pattern.test(message)));
 if(authentication)return selectPolicy({matchResults:{auth:'match'}},policies);
 const structured=selectPolicy(facts,policies);
 if(structured.status!=='no_match')return structured;
 if(messages.some(message=>/\bstream disconnected before completion\b|\berror sending request for url\b|\bconnection reset by peer\b|\bconnection refused\b|\bconnection timed out\b|\bnetwork is unreachable\b|\bdns (?:error|lookup failed)\b|\btemporary failure in name resolution\b/iu.test(message)))return selectPolicy({matchResults:{network:'match'}},policies);
 return selectPolicy({...facts,matchResults:matchBatches(text,policies)},policies);
}
function hookStatus(hook,config,event=hook.hook_event_name) {
  const post=event==="PostModelRequest";
  if(!config.enabled || !(post?config.postModelRequestHookEnabled:config.stopHookEnabled))return "disabled";
  if(hook.hook_event_name&&hook.hook_event_name!==event)return "no_match";
  if(!post && hook.stop_hook_active)return "recursive";
  if(!hook.session_id || post && (!hook.turn_id || hook.status!=="failed"))return "no_match";
  const text=post?(typeof hook.error==="string"?hook.error:hook.error?.message):hook.last_assistant_message;
  if(config.exceptionPolicies){
    const decision=exceptionDecision(post?hook.error:null,typeof text==='string'?text:'',config);
    if(decision.status==='disabled')return decision.type+'_disabled';
    return ['selected','indeterminate'].includes(decision.status)?'matched':'no_match';
  }
  return typeof text==="string" && matches(text,config)?"matched":"no_match";
}
const textOf = turn=>[typeof turn.error==='string'?turn.error:turn.error?.message||"",turn.evidenceText??(turn.items||[]).filter(i=>i.type==="agentMessage").map(i=>i.text||"").join("\n")].join("\n");
const isCompact = turn=>turn?.status==="completed" && turn.items?.some(i=>i.type==="contextCompaction") && !turn.items.some(i=>i.type==="userMessage");
const isFailedCompact = turn=>turn?.status==="failed" && (turn.error?.message||"").startsWith("Error running remote compact task:") && !(turn.items||[]).some(i=>i.type==="userMessage");
const isEmptyInterrupted = turn=>turn?.status==="interrupted" && !turn.error && Array.isArray(turn.items) && turn.items.length===0 && !turn.evidenceText && !turn.nextItemCursor && !turn.hasMoreItems && !turn.itemsTruncated;
const sourceFingerprint=value=>hash(JSON.stringify({threadId:value.thread.id,project:value.thread.cwd,hostId:value.thread.hostId,model:value.thread.model,effort:value.thread.reasoningEffort,turn:{id:value.turns?.[0]?.id,status:value.turns?.[0]?.status,error:value.turns?.[0]?.error,items:value.turns?.[0]?.items,evidenceText:value.turns?.[0]?.evidenceText}}));
function classify(snapshot,goal,config=defaults,{stop=false}={}) {
  if(snapshot.evidence&&snapshot.evidence.completeness!=="complete")return null;
  if(snapshot.thread.status?.type==="active")return null;
  const turns=snapshot.turns||[],latest=turns[0];
  if(!latest)return null;
  let index=isCompact(latest)?1:0;
  const failedCompactionTurnId=isFailedCompact(turns[index])?turns[index].id:null;
  while(isFailedCompact(turns[index]))index++;
  const interrupted=turns[index];
  if(!interrupted)return null;
  const exception=config.exceptionPolicies?exceptionDecision(interrupted.error,textOf(interrupted),config):null;
  if(exception?exception.status==='no_match':!matches(textOf(interrupted),config))return null;
  if(!stop && interrupted.status!=="failed" && !["paused","blocked"].includes(goal?.status))return null;
  return {interruptionId:interrupted.id,compacted:isCompact(latest),compactionTurnId:isCompact(latest)?latest.id:null,...(failedCompactionTurnId?{failedCompactionTurnId}:{}),...(exception?{exception:{...exception,fingerprint:hash(JSON.stringify(config.exceptionPolicies[exception.type]))}}:{})};
}
function recordedCandidate(snapshot,goal,config,root) {
  if(goal?.status!=="blocked" || snapshot.thread.status?.type==="active" || snapshot.thread.hostId && snapshot.thread.hostId!=="local")return null;
  const turns=snapshot.turns||[],wrappers=[],failedCompactTurnIds=[],emptyTurnIds=[];let index=0;
  if(isCompact(turns[0]))wrappers.push(turns[index++]);
  while(isFailedCompact(turns[index]) || isEmptyInterrupted(turns[index])) {
    const turn=turns[index++];if(isEmptyInterrupted(turn))emptyTurnIds.push(turn.id);else {wrappers.push(turn);failedCompactTurnIds.push(turn.id);}
  }
  const original=turns[index];if(!emptyTurnIds.length || original?.status!=="failed")return null;
  const saved=readJson(path.join(root,"state",hash(snapshot.thread.id+"\n"+original.id)+".json"));
  if(saved?.id!==snapshot.thread.id || saved.interruptionId!==original.id || !matchesGoalEvidence(saved.goalBefore,goal))return null;
  if(saved.sourceCwd!==snapshot.thread.cwd || saved.sourceModel!==snapshot.thread.model || saved.sourceEffort!==snapshot.thread.reasoningEffort)return null;
  const candidate=classify({...snapshot,turns:[...wrappers,original]},goal,config);
  if(!candidate)return null;
  const savedFailedEmpty=saved.status==="compact_failed"&&saved.commandAttempted===true&&saved.compactObservationReady===true&&emptyTurnIds.includes(saved.compactionTurnId);
  const savedFailedCompact=saved.commandAttempted===true&&failedCompactTurnIds.includes(saved.compactionTurnId);
  const unknownEmptyTurns=emptyTurnIds.some(turnId=>turnId!==saved.compactionTurnId);
  const legacyCompactAttemptCount=!unknownEmptyTurns&&(savedFailedEmpty||savedFailedCompact)?failedCompactTurnIds.length+(savedFailedEmpty?1:0):undefined;
  return {...candidate,historicalEmptyTurnIds:emptyTurnIds,...(savedFailedEmpty?{failedCompactionTurnId:saved.compactionTurnId}:{}),...(Number.isSafeInteger(legacyCompactAttemptCount)?{legacyCompactAttemptCount}:{})};
}
function writeJson(file,value) {
  fs.mkdirSync(path.dirname(file),{recursive:true});
  const temp=file+"."+process.pid+"."+crypto.randomUUID()+".tmp";
  try {
    const fd=fs.openSync(temp,"wx",0o600);try{fs.writeFileSync(fd,JSON.stringify(value,null,2),"utf8");fs.fsyncSync(fd);}finally{fs.closeSync(fd);}
    renameWithRetry(temp,file);
  } finally {try{fs.unlinkSync(temp);}catch{}}
}
function readJson(file) {try{return JSON.parse(fs.readFileSync(file,"utf8").replace(/^\uFEFF/,""));}catch(error){if(error.code==="ENOENT")return null;throw error;}}
function acquireLock(file) {
  fs.mkdirSync(path.dirname(file),{recursive:true});
  try {const fd=fs.openSync(file,"wx");fs.writeFileSync(fd,JSON.stringify({pid:process.pid}));return ()=>{fs.closeSync(fd);fs.unlinkSync(file);};}
  catch(error) {
    if(error.code!=="EEXIST")throw error;
    let owner;try{owner=readJson(file);}catch(error){if(error instanceof SyntaxError)return null;throw error;}
    if(!owner?.pid)return null;
    try{process.kill(owner.pid,0);return null;}catch(dead){if(dead.code!=="ESRCH")return null;}
    fs.unlinkSync(file);return acquireLock(file);
  }
}
function taskGate(task,now=Date.now()) {
  if(task.kind==="unknown"||task.phase==="manual_review")return {status:"manual_review",reason:task.reason||task.lastReason};
  if(task.phase==="resolved")return {status:"duplicate"};
  if(task.phase==="superseded")return {status:"changed"};
  if(task.nextAttemptAt&&Date.parse(task.nextAttemptAt)>now)return {status:"waiting_retry",nextAttemptAt:task.nextAttemptAt};
  return null;
}
class Recovery {
  constructor(config,dataRoot,deps) {this.config={...defaults,...config};this.root=dataRoot;this.deps=deps;this.tail=Promise.resolve();}
  serial(action) {const result=this.tail.then(action);this.tail=result.catch(()=>{});return result;}
  async stop(hook) {
    const status=hookStatus(hook,this.config,"Stop");if(status!=="matched")return {status};
    return this.serial(()=>this.recover(hook.session_id,{stop:true,turnId:hook.turn_id}));
  }
  async postModelRequest(hook) {
    const status=hookStatus(hook,this.config,"PostModelRequest");if(status!=="matched")return {status};
    return this.serial(()=>this.recover(hook.session_id,{stop:true,turnId:hook.turn_id,requestFailed:true}));
  }
  scanOne(id) {return this.serial(()=>this.recover(id,{retryGoalTest:true}));}
  async recover(id,{stop=false,turnId,requestFailed=false,retryGoalTest=false,registerOnly=false}={}) {
    if(!this.config.enabled)return {status:"disabled"};
    const now=()=>this.deps.now?.()??Date.now();
    const evidencePending=value=>{
      if(!value.evidence||value.evidence.completeness==="complete")return;
      const file=path.join(this.root,"pending",hash(id)+".json"),previous=readJson(file);
      const pending=previous?.id===id&&!stop?previous:{id,stop,turnId,requestFailed};
      writeJson(file,{...pending,evidencePending:true});return {status:"evidence_pending",reason:value.evidence.reason||"source_evidence_incomplete"};
    };
    const scope=(snapshot,turnId,leased=false)=>checkThreadScope(this.root,id,this.deps,{snapshot,turnId,settings:this.deps.config?this.deps.config():this.config,now:now()},leased);
    let excluded=await scope();if(excluded)return excluded;
    let snapshot=await this.deps.read(id);
    excluded=await scope(snapshot);if(excluded)return excluded;
    let incomplete=evidencePending(snapshot);if(incomplete)return incomplete;
    if(snapshot.thread.id!==id)throw new Error("source_session_mismatch");
    const connectivityOptions={stop,turnId,requestFailed,retryGoalTest,registerOnly};
    let connectivity,initialGoal;
    if(typeof this.deps.resumeConnectivity==='function'){
      const {ConnectivityRecovery}=require('./connectivity-recovery.cjs');
      connectivity=new ConnectivityRecovery(this.config,this.root,this.deps);
      initialGoal=await this.deps.goal(id);
      const result=await connectivity.recover(snapshot,initialGoal,connectivityOptions);
      if(result)return result;
    }
    const sourceThread={id:snapshot.thread.id,cwd:snapshot.thread.cwd,hostId:snapshot.thread.hostId};
    let activeState;
    if(snapshot.thread.status?.type==="active" && isExpectedCompact(snapshot,snapshot.turns?.[0]?.id)) {
      const queued=readJson(path.join(this.root,"pending",hash(id)+".json"));
      for(const original of new Set([turnId,queued?.turnId,snapshot.turns?.[1]?.id].filter(Boolean))) {
        const saved=readJson(path.join(this.root,"state",hash(id+"\n"+original)+".json"));
        if(saved?.compactionTurnId===snapshot.turns[0].id && saved.compactObservationReady && saved.goalTest && saved.status!=="recovered"){activeState=saved;break;}
      }
    }
    if(snapshot.thread.status?.type==="active" && !activeState) {
      if(!stop)return {status:"running"};
      await this.deps.wait(id,this.config.waitForIdleSeconds*1000);snapshot=await this.deps.read(id);
      excluded=await scope(snapshot);if(excluded)return excluded;
      incomplete=evidencePending(snapshot);if(incomplete)return incomplete;
      if(snapshot.thread.id!==id)throw new Error("source_session_mismatch");
      if(snapshot.thread.status?.type==="active")return {status:"running"};
      // The final request error may only become visible after the turn settles.
      if(connectivity){
        const currentGoal=await this.deps.goal(id);
        const goalChanged=initialGoal ? !sameGoal(initialGoal,currentGoal) : currentGoal!=null;
        if(goalChanged)return {status:'goal_changed'};
        const result=await connectivity.recover(snapshot,currentGoal,connectivityOptions);
        if(result)return result;
      }
    }
    if(requestFailed && isFailedCompact(snapshot.turns?.[0]))return {status:"no_match"};
    const sourceModel=snapshot.thread.model,sourceEffort=snapshot.thread.reasoningEffort;
    const beforeGoal=await this.deps.goal(id);
    let candidate=activeState?{interruptionId:activeState.interruptionId,compacted:false,compactionTurnId:activeState.compactionTurnId}:classify(snapshot,beforeGoal,this.config,{stop});
    if(!candidate && retryGoalTest)candidate=recordedCandidate(snapshot,beforeGoal,this.config,this.root);
    if(requestFailed && candidate?.interruptionId!==turnId) {
      const latest=snapshot.turns?.[0];
      if(retryGoalTest && turnId && latest?.id && latest.id!==turnId){
        // A scan re-evaluates current evidence; a late Hook still owns only its original turn.
        candidate=classify(snapshot,beforeGoal,this.config);
        if(!candidate){
          const result={status:"deferred",reason:"pending_source_turn_changed",requiresReview:true,currentTurnId:latest.id,currentTurnStatus:latest.status};
          const report={id,sourceTitle:snapshot.thread.title,sourceCwd:sourceThread.cwd,sourceModel,sourceEffort,interruptionId:turnId,goalBefore:goalEvidence(beforeGoal),goalTestExpectedAnswer:String(this.config.goalTest.expectedAnswer),scanIntervalSeconds:this.config.scanIntervalSeconds,...result,updatedAt:new Date(now()).toISOString()};
          this.deps.log(report);try{this.deps.report?.(report,sourceThread);}catch(error){this.deps.log({event:"result_report_failed",id,reason:error.message});}
          return result;
        }
        stop=false;requestFailed=false;turnId=candidate.interruptionId;
      }else{
        if(!turnId || latest?.id!==turnId || latest.status!=="failed")return {status:"changed"};
        if(this.config.exceptionPolicies)return evidencePending({evidence:{completeness:'unknown',reason:'source_exception_not_confirmed'}});
        candidate={interruptionId:turnId,compacted:false};
      }
    }
    if(stop && !candidate && !this.config.exceptionPolicies) {
      const latest=snapshot.turns?.[0];
      if(latest && turnId && turnId===latest.id && !isCompact(latest))candidate={interruptionId:latest.id,compacted:false};
    }
    if(!candidate)return {status:"no_match"};
    excluded=await scope(snapshot,candidate.interruptionId);if(excluded)return excluded;
    if(candidate.exception?.status==='disabled'){
      const directHook=stop&&!retryGoalTest;
      return {status:directHook ? candidate.exception.type+'_disabled' : 'no_match'};
    }
    if(candidate.exception?.status==='indeterminate')return evidencePending({evidence:{completeness:'unknown',reason:candidate.exception.reason}});
    const withoutCompact=['backoff_iq','fixed_iq'].includes(candidate.exception?.action);
    if(candidate.exception&&!['compact_iq','compact_only','notify','backoff_iq','fixed_iq'].includes(candidate.exception.action)){writeJson(path.join(this.root,'pending',hash(id)+'.json'),{id,stop,turnId:candidate.interruptionId,requestFailed});return {status:'deferred',reason:'exception_executor_pending',exceptionType:candidate.exception.type};}
    if(withoutCompact&&(!beforeGoal||beforeGoal.status!=='blocked'||snapshot.thread.hostId!=='local'||candidate.compacted||snapshot.turns[0].id!==candidate.interruptionId))return {status:'manual_review',reason:'exception_goal_boundary_unverified'};
    if(withoutCompact&&beforeGoal.token_budget!=null&&beforeGoal.tokens_used>=beforeGoal.token_budget)return {status:'manual_review',reason:'goal_budget_exhausted'};
    const key=hash(id+"\n"+candidate.interruptionId);
    const file=path.join(this.root,"state",key+".json");
    const taskPath=taskFile(this.root,id+"\n"+candidate.interruptionId);
    let savedTask=readTask(taskPath);
    const currentTaskGate=task=>{const gate=taskGate(task,now());return withoutCompact&&gate?.status==='waiting_retry'&&task.policyFingerprint!==candidate.exception.fingerprint?null:gate;};
    const initialGate=currentTaskGate(savedTask);if(initialGate)return initialGate;
    let taskRecord=savedTask.kind==="missing"?null:savedTask;
    let state=readJson(file);
    const duplicate=state=>state && (state.status==="recovered" || state.status==='notified'&&state.exceptionPolicyFingerprint===candidate.exception?.fingerprint&&state.goalBefore?.goalId===(beforeGoal?.goal_id??undefined) || !candidate.compacted && ["compact_unconfirmed","command_pending"].includes(state.status) && (!candidate.failedCompactionTurnId || candidate.failedCompactionTurnId===state.failedCompactionTurnId));
    const duplicateResult=state=>['recovered','notified'].includes(state.status)?{status:"duplicate",previousStatus:state.status}:{status:"compact_unconfirmed",previousStatus:state.status,requiresReview:true,reason:state.reason||"command_delivery_unconfirmed"};
    if(duplicate(state))return duplicateResult(state);
    const taskBase={writerVersion:this.deps.writerVersion,jobKind:"exception_recovery",jobKey:id+"\n"+candidate.interruptionId,sourceThreadId:id,sourceProject:sourceThread.cwd,goalEvidence:goalEvidence(beforeGoal),interruptionId:candidate.interruptionId,policyFingerprint:withoutCompact?candidate.exception.fingerprint:hash(JSON.stringify(this.config.exceptionPolicies||{})),testFingerprint:hash(JSON.stringify(this.config.goalTest||{}))};
    const pending={id,stop,turnId:candidate.interruptionId,...(requestFailed?{requestFailed:true}:{})};
    if(registerOnly){
      taskRecord=registerTask(taskPath,createTask({...taskBase,nextAttemptAt:new Date(now()).toISOString(),wakeOn:"task_registration"}));
      if(taskRecord.kind==="unknown")return {status:"manual_review",reason:taskRecord.reason};
      return {status:"queued",jobKey:taskBase.jobKey,dueAt:taskRecord.nextAttemptAt||taskRecord.createdAt,options:{stop,turnId:candidate.interruptionId,requestFailed,retryGoalTest}};
    }
    let sessionLease=null;
    if(this.deps.acquireSessionLease) {
      try{sessionLease=await this.deps.acquireSessionLease(leaseFile(this.root,id),{id,candidate,beforeGoal});}
      catch(error){writeJson(path.join(this.root,"pending",hash(id)+".json"),pending);return {status:"deferred",reason:error.message};}
      if(!sessionLease){writeJson(path.join(this.root,"pending",hash(id)+".json"),pending);return {status:"busy"};}
    }
    let release;
    try {
      savedTask=readTask(taskPath);
      const acquiredGate=currentTaskGate(savedTask);if(acquiredGate)return acquiredGate;
      taskRecord=savedTask.kind==="missing"?null:savedTask;
      // Runtime routes own their short UI lock; retain the legacy dependency contract for other callers.
      release=this.deps.commandScopedDesktopLock?()=>{}:acquireLock(path.join(this.root,"desktop.lock"));
      if(!release) {if(savedTask.kind==="missing")writeTask(taskPath,createTask({...taskBase,phase:"waiting_retry",wakeOn:"desktop_lock",lastReason:"busy"}));writeJson(path.join(this.root,"pending",hash(id)+".json"),pending);return {status:"busy"};}
    } finally {if(!release)await sessionLease?.release?.();}
    const taskPhase=status=>status==='waiting_retry'?'waiting_retry':({notified:"not_restored",preparing_command:"preparing_command",command_pending:"command_pending",compact_started:"testing",compact_observed:"testing",compacted:"testing",goal_test_running:"testing",goal_test_pending:"testing",goal_test_passed:"testing",goal_test_failed:"not_restored",resume_pending:"resume_pending",deferred:"waiting_retry",busy:"waiting_retry",compact_unconfirmed:"reconcile_pending",resume_unconfirmed:"reconcile_pending",compact_failed:"not_restored",goal_changed:"not_restored",goal_test_changed:"not_restored",changed:"superseded",disabled:"superseded",recovered:"resolved"}[status]||"manual_review");
    const saveTask=(status,recordState,extra={})=>{
      const commandReceipt={...(taskRecord?.commandReceipt||{}),commandAttempted:recordState?.commandAttempted===true||taskRecord?.commandReceipt?.commandAttempted===true,ownerPid:recordState?.commandOwnerPid||taskRecord?.commandReceipt?.ownerPid||null,channel:recordState?.compactChannel||recordState?.compactAttemptedChannel||taskRecord?.commandReceipt?.channel||null,reconciled:recordState?.compactReconciled===true||taskRecord?.commandReceipt?.reconciled===true};
      const pauseReceipt={...(taskRecord?.pauseReceipt||{}),resumeAttempted:recordState?.resumeAttempted===true||taskRecord?.pauseReceipt?.resumeAttempted===true,resumeDelivery:recordState?.resumeDelivery||taskRecord?.pauseReceipt?.resumeDelivery||null,ownerPid:recordState?.resumeOwnerPid||taskRecord?.pauseReceipt?.ownerPid||null,channel:recordState?.resumeChannel||recordState?.resumeAttemptedChannel||taskRecord?.pauseReceipt?.channel||null,reconciled:recordState?.resumeReconciled===true||taskRecord?.pauseReceipt?.reconciled===true};
      taskRecord=writeTask(taskPath,createTask({...taskBase,...taskRecord,writerVersion:this.deps.writerVersion||taskRecord?.writerVersion,...(withoutCompact?{policyFingerprint:candidate.exception.fingerprint}:{}),phase:taskPhase(status),attemptIndex:recordState?.policyAttemptIndex??(recordState?.goalTestAttempt||taskRecord?.attemptIndex||0),roundIndex:recordState?.roundIndex??taskRecord?.roundIndex??0,nextAttemptAt:recordState?.nextAttemptAt||null,wakeOn:recordState?.wakeOn??(["deferred","goal_test_failed"].includes(status)?"scan":taskRecord?.wakeOn||null),lastReason:extra.reason||recordState?.reason||taskRecord?.lastReason||null,commandReceipt,pauseReceipt}));
      return taskRecord;
    };
    const save=(status,extra={},publish=true)=>{
      state={...state,id,sourceTitle:snapshot.thread.title,sourceCwd:state?.sourceCwd||sourceThread.cwd,sourceModel,sourceEffort,scanIntervalSeconds:this.config.scanIntervalSeconds,goalTestExpectedAnswer:String(this.config.goalTest.expectedAnswer),interruptionId:candidate.interruptionId,status,...extra,updatedAt:new Date(now()).toISOString()};writeJson(file,state);saveTask(status,state,extra);this.deps.log(state);
      if(publish)try{this.deps.report?.(state,sourceThread);}catch(error){this.deps.log({event:"result_report_failed",id,reason:error.message});}
      return {status,...extra};
    };
    const needsTest=this.config.resumeGoalAfterCompact && beforeGoal && ["paused","blocked"].includes(beforeGoal.status);
    let parallelGate;
    const testGoal=async target=>{
      const excluded=await scope(target,candidate.interruptionId,true);if(excluded)return {passed:false,reason:excluded.reason,scopeResult:excluded};
      const currentGoal=await this.deps.goal(id);
      if(!sameGoal(beforeGoal,currentGoal))return {passed:false,reason:"goal_changed"};
      const fingerprint=hash(JSON.stringify({validation:"raw-transcript-v1",cleanup:"registered-delete-v2",settings:this.config.goalTest,model:target.thread.model,effort:target.thread.reasoningEffort,goalId:currentGoal.goal_id,...(withoutCompact?{exceptionPolicy:candidate.exception.fingerprint,roundIndex:state?.roundIndex||0}:{})}));
      const sameSettings=state?.gateFingerprint===fingerprint;
      // Scans retry wrong answers and transport failures. Repeated Hooks and
      // ownership or provenance failures retain their existing result.
      if(sameSettings && state?.goalTest && !withoutCompact && !(retryGoalTest && canRetryTest(state.goalTest))){
        if(this.deps.validateGoalTestResult&&!this.deps.validateGoalTestResult(state.goalTest,target,this.config.goalTest))return {passed:false,outcome:"invalid",validity:"invalid",reason:"test_result_not_committed",cached:true};
        return {...state.goalTest,cached:true};
      }
      if(!this.deps.goalTest)return {passed:false,reason:"goal_test_unavailable"};
      const existing=sameSettings?state?.goalTestRunning:undefined;
      const continuing=sameSettings&&(existing||!state.goalTest&&state.goalTestAttempt>0);
      let attempt=continuing?(state.goalTestAttempt||1):sameSettings?(state.goalTestAttempt||(state.goalTest?1:0))+1:1;
      let requestKey=hash(JSON.stringify({sourceThreadId:id,interruptionId:candidate.interruptionId,fingerprint,attempt}));
      let modelLease;
      if(this.deps.acquireModelTestLease) {
        try{modelLease=await this.deps.acquireModelTestLease({existing,sourceThreadId:id,requestKey,retryCreation:retryGoalTest&&!existing?.threadId});}
        catch(error){return {passed:false,reason:error.message||"model_test_lease_unknown",deferred:true};}
        if(!modelLease)return {passed:false,reason:"model_test_busy",deferred:true};
        if(modelLease.retryCreation){
          attempt++;
          requestKey=hash(JSON.stringify({sourceThreadId:id,interruptionId:candidate.interruptionId,fingerprint,attempt}));
        }
      }
      try {
        const excluded=await scope(target,candidate.interruptionId,true);if(excluded)return {passed:false,reason:excluded.reason,scopeResult:excluded};
        save("goal_test_running",{gateFingerprint:fingerprint,goalTest:null,goalTestAttempt:attempt,goalTestExpectedAnswer:String(this.config.goalTest.expectedAnswer),goalTestRunning:existing||null,reason:null,cached:false,...(withoutCompact?{nextAttemptAt:null,wakeOn:'model_result'}:{})});
        let result=await this.deps.goalTest(target,this.config.goalTest,{existing,requestKey,onCreated:info=>save("goal_test_running",{gateFingerprint:fingerprint,goalTestRunning:info,...(withoutCompact&&info.threadId!==state.policyTestThreadId?{policyTestThreadId:info.threadId,policyAttemptIndex:(state.policyAttemptIndex||0)+1}:{})})});
        const afterScope=await scope(undefined,undefined,true);if(afterScope)return {passed:false,reason:afterScope.reason,scopeResult:afterScope};
        const serviceTimeout=candidate.exception?.type==='service'&&result.reason==='test_timeout'&&result.threadId&&result.threadId===state.goalTestRunning?.threadId;
        if(result.lifecycle==="timeout_unknown"&&!serviceTimeout){save("goal_test_pending",{gateFingerprint:fingerprint,goalTest:null,goalTestObservation:result,reason:result.reason});return {...result,pending:true};}
        if(result.passed&&this.deps.validateGoalTestResult&&!this.deps.validateGoalTestResult(result,target,this.config.goalTest))result={...result,passed:false,outcome:"invalid",validity:"invalid",sealed:false,reason:"test_result_not_committed"};
        // The business branch commits its retry deadline before publishing a failure.
        save(result.passed?"goal_test_passed":"goal_test_failed",{gateFingerprint:fingerprint,goalTest:result,goalTestRunning:null},!withoutCompact||result.passed);
        return result;
      } finally {try{await modelLease?.release?.();}catch(error){this.deps.log({event:"model_test_lease_release_failed",id,reason:error.message});}}
    };
    try {
      // Re-read after taking the desktop lock: another entry may already have recovered it.
      state=readJson(file);
      if(duplicate(state))return duplicateResult(state);
      if(!state&&taskRecord?.commandReceipt?.commandAttempted)return {status:candidate.compacted?"manual_review":"compact_unconfirmed",requiresReview:true,reason:"task_recovery_evidence_missing"};
      if(state?.goalBefore && beforeGoal) {
        if(!matchesGoalEvidence(state.goalBefore,beforeGoal))return save("goal_changed");
      }
      const resumeReceipt=taskRecord?.pauseReceipt,resumeDelivery=resumeReceipt?.resumeDelivery||state?.resumeDelivery;
      if(["paused","blocked"].includes(beforeGoal?.status)&&(state?.status==="resume_unconfirmed"||(resumeReceipt?.resumeAttempted||state?.resumeAttempted)&&resumeDelivery!=="not_sent"))return {status:"resume_unconfirmed",requiresReview:true,reason:state?.reason||"resume_delivery_unknown"};
      const fresh=await this.deps.read(id);
      excluded=await scope(fresh,candidate.interruptionId,true);if(excluded)return excluded;
      incomplete=evidencePending(fresh);if(incomplete)return incomplete;
      if(fresh.thread.status?.type==="active" && !(activeState && isExpectedCompact(fresh,activeState.compactionTurnId)))return {status:"running"};
      if(fresh.turns?.[0]?.id!==snapshot.turns?.[0]?.id)return {status:"changed"};
      if(candidate.historicalEmptyTurnIds) {
        const currentGoal=await this.deps.goal(id),confirmed=recordedCandidate(fresh,currentGoal,this.config,this.root);
        if(!confirmed || confirmed.interruptionId!==candidate.interruptionId || JSON.stringify(confirmed.historicalEmptyTurnIds)!==JSON.stringify(candidate.historicalEmptyTurnIds))return {status:"changed"};
      }
      if(candidate.exception?.action==='notify'){
        const currentGoal=await this.deps.goal(id);if(beforeGoal?!sameGoal(beforeGoal,currentGoal):currentGoal!=null)return save('goal_changed');
        const decision=classify(fresh,currentGoal,this.config,{stop})?.exception;
        if(decision?.status!=='selected'||decision.type!==candidate.exception.type||decision.fingerprint!==candidate.exception.fingerprint)return {status:'changed'};
        fs.rmSync(path.join(this.root,'pending',hash(id)+'.json'),{force:true});
        return save('notified',{goalBefore:goalEvidence(beforeGoal),exceptionType:decision.type,exceptionPolicyFingerprint:decision.fingerprint,reason:'exception_policy_notify',goalTest:null});
      }
      if(withoutCompact){
        const policy=this.config.exceptionPolicies[candidate.exception.type];
        const originalSource=state?.exceptionSourceFingerprint||sourceFingerprint(snapshot);
        if(sourceFingerprint(snapshot)!==originalSource||sourceFingerprint(fresh)!==originalSource)return save('changed',{reason:'exception_recovery_context_changed',nextAttemptAt:null});
        const freshGoal=await this.deps.goal(id);
        if(!sameGoal(beforeGoal,freshGoal)||freshGoal.status!==beforeGoal.status)return save('goal_changed',{nextAttemptAt:null});
        const service=candidate.exception.type==='service';
        const resumeFile=path.join(this.root,'state','service-resumes',hash(id)+'.json');
        const scheduleRetry=(status,reason,{reset=false,roundIndex=state?.roundIndex||0,noReply=false}={})=>{
          const attempt=reset?0:state?.policyAttemptIndex||0;
          const exhausted=!reset&&attempt>=policy.retry.maxAttempts;
          let start=now();
          let failures=state?.serviceFailures||0;
          let delay;
          if(service){
            const first=reset&&!state?.exceptionPolicyFingerprint;
            if(first){
              // A successful test does not prove that the resumed Goal can reach the service.
              const previous=readJson(resumeFile);
              if(previous&&matchesGoalEvidence(previous.goal,beforeGoal)){
                // A periodic scan can discover a fast relapse after the retry window has passed.
                const completedAt=fresh.turns[0].completedAt;
                const ended=Number.isFinite(completedAt)?Math.round(completedAt*1000):start;
                const failedAt=ended>=previous.at&&ended<=start?ended:start;
                if(failedAt<deadlineAfter(previous.at,policy.retry.intervalSeconds)){
                  failures=previous.failures+1;
                  start=failedAt;
                }
              }
            }
            if(noReply)failures++;
            delay=first&&!failures?SERVICE_FIRST_TEST_DELAY_SECONDS:retryDelaySeconds(policy,Math.max(0,failures-1));
          }else delay=retryDelaySeconds(policy,attempt);
          // No response starts the next round's timer now, including at the per-round limit.
          const due=exhausted&&!noReply?null:new Date(deadlineAfter(start,delay)).toISOString();
          return save(status,{
            goalBefore:state?.goalBefore||goalEvidence(beforeGoal),exceptionSourceFingerprint:originalSource,
            exceptionType:candidate.exception.type,exceptionPolicyFingerprint:candidate.exception.fingerprint,
            policyAttemptIndex:attempt,roundIndex,roundExhausted:exhausted,nextAttemptAt:due,exceptionDueAt:due,
            wakeOn:due?'deadline':'scan',reason,...(service?{serviceFailures:failures}:{}),
            ...(reset?{goalTest:null,goalTestRunning:null,goalTestAttempt:0,gateFingerprint:null,policyTestThreadId:null,testBlocked:false}:{})
          });
        };
        if(state?.exceptionPolicyFingerprint!==candidate.exception.fingerprint)return scheduleRetry('waiting_retry','exception_retry_wait',{reset:true});
        if(state.testBlocked)return {status:'manual_review',reason:state.reason};
        if(state.roundExhausted){
          const roundIndex=(state.roundIndex||0)+1;
          if(service&&state.exceptionDueAt){
            state={...state,roundIndex,roundExhausted:false,policyAttemptIndex:0,policyTestThreadId:null};
          }else{
            if(!retryGoalTest)return {status:'waiting_scan',reason:'exception_round_exhausted'};
            return scheduleRetry('waiting_retry','exception_retry_wait',{reset:true,roundIndex});
          }
        }
        const currentConfig=this.deps.config?await this.deps.config():this.config;
        if(!currentConfig.enabled||!currentConfig.exceptionPolicies?.[candidate.exception.type]?.enabled)return save('deferred',{reason:'policy_disabled',nextAttemptAt:null,wakeOn:'settings'});
        if(hash(JSON.stringify(currentConfig.exceptionPolicies[candidate.exception.type]))!==candidate.exception.fingerprint||hash(JSON.stringify(currentConfig.goalTest))!==hash(JSON.stringify(this.config.goalTest)))return save('deferred',{reason:'exception_settings_changed',nextAttemptAt:null,wakeOn:'settings'});
        // Only a host-verified conditional adapter may implement this new action.
        // The ordinary legacy resume route is deliberately not an adapter.
        if(typeof this.deps.resumeException!=='function'||this.deps.supportsException&&!this.deps.supportsException(candidate.exception))return save('deferred',{reason:'conditional_goal_control_unverified',nextAttemptAt:null,wakeOn:'scan'});
        const testSettingsFingerprint=hash(JSON.stringify(this.config.goalTest)),tested=await testGoal(snapshot);
        if(!tested.passed){
          if(tested.pending)return save('goal_test_pending',{reason:tested.reason,nextAttemptAt:null,wakeOn:'model_result'});
          if(service&&tested.deferred&&['model_test_pending','model_test_busy'].includes(tested.reason))return scheduleRetry('deferred',tested.reason);
          if(tested.deferred)return save('deferred',{reason:tested.reason,nextAttemptAt:null,wakeOn:'resource'});
          if(service&&['test_no_reply','test_timeout'].includes(tested.reason)&&(!tested.cleanupError||tested.cleanupError===tested.reason)){
            return scheduleRetry('goal_test_failed',tested.reason,{noReply:true});
          }
          if(!canRetryTest(tested))return save('goal_test_failed',{reason:tested.reason,nextAttemptAt:null,wakeOn:'manual_review',testBlocked:true});
          return scheduleRetry('goal_test_failed',tested.reason);
        }
        const currentGoal=await this.deps.goal(id),current=await this.deps.read(id);
        incomplete=evidencePending(current);if(incomplete)return incomplete;
        if(!sameGoal(beforeGoal,currentGoal)||currentGoal.status!==beforeGoal.status)return save('goal_changed',{nextAttemptAt:null});
        const latestConfig=this.deps.config?await this.deps.config():this.config,decision=classify(current,currentGoal,latestConfig)?.exception;
        if(!latestConfig.enabled||!latestConfig.exceptionPolicies?.[candidate.exception.type]?.enabled||hash(JSON.stringify(latestConfig.exceptionPolicies[candidate.exception.type]))!==candidate.exception.fingerprint||hash(JSON.stringify(latestConfig.goalTest))!==testSettingsFingerprint)return save('deferred',{reason:'exception_settings_changed',nextAttemptAt:null,wakeOn:'settings'});
        if(sourceFingerprint(current)!==originalSource||current.thread.status?.type==='active')return save('changed',{reason:'exception_recovery_context_changed',nextAttemptAt:null});
        if(decision?.status==='indeterminate')return evidencePending({evidence:{completeness:'unknown',reason:decision.reason}});
        if(decision?.status!=='selected'||decision.type!==candidate.exception.type||decision.fingerprint!==candidate.exception.fingerprint)return save('deferred',{reason:'exception_settings_changed',nextAttemptAt:null,wakeOn:'settings'});
        const proof={kind:'exception',sourceThreadId:id,sourceFingerprint:originalSource,testSettingsFingerprint,goal:goalEvidence(beforeGoal),interruptionId:candidate.interruptionId,policyType:candidate.exception.type,policyFingerprint:candidate.exception.fingerprint,dueAt:state.exceptionDueAt,test:tested};
        try{
          save('resume_pending',{resumeAttempted:false,resumeDelivery:'not_sent',resumeOwnerPid:process.pid,reason:null,nextAttemptAt:null});
          const resumed=await this.deps.resumeException(current,this.config,{expectedGoal:beforeGoal,proof,onCommandAttempt:info=>save('resume_pending',{resumeAttempted:true,resumeDelivery:'unknown',resumeAttemptedChannel:info?.channel})});
          if(!state.resumeAttempted||resumed?.confirmed!==true||resumed.goalId!==beforeGoal.goal_id)throw new Error('conditional_goal_receipt_unconfirmed');
          const after=await this.deps.goal(id);if(!sameGoal(beforeGoal,after))return save('goal_changed');
          if(!['active','complete'].includes(after.status))throw new Error('conditional_goal_state_unconfirmed');
          fs.rmSync(path.join(this.root,'pending',hash(id)+'.json'),{force:true});
          return save('recovered',{resumeDelivery:'acknowledged',resumeChannel:resumed.channel,goalId:after.goal_id,goalStatus:after.status,goalAfter:goalEvidence(after),nextAttemptAt:null,wakeOn:null});
        }catch(error){
          const unsent=error.safeToRetry===true&&error.commandAttempted===false;
          if(unsent){save('deferred',{reason:error.message,resumeDelivery:'not_sent'});return scheduleRetry('deferred',error.message);}
          return save('resume_unconfirmed',{reason:error.message,resumeDelivery:'unknown',nextAttemptAt:null,wakeOn:'source_event'});
        }finally{
          if(service&&state.resumeAttempted&&state.resumeDelivery!=='not_sent'){
            // A rapid failure can block the next turn before the resume receipt arrives.
            writeJson(resumeFile,{at:now(),goal:state.goalAfter||state.goalBefore,failures:state.serviceFailures||0});
          }
        }
      }
      if(candidate.failedCompactionTurnId && state?.compactionTurnId===candidate.failedCompactionTurnId)save("compact_failed",{compactionTurnId:null,compactObservationReady:false,...(!Number.isSafeInteger(state.compactAttemptCount)&&Number.isSafeInteger(candidate.legacyCompactAttemptCount)?{compactAttemptCount:candidate.legacyCompactAttemptCount}:{})});
      const compactAttempts=compactAttemptsOf(state);
      if(!candidate.compacted&&!state?.compactionTurnId&&compactAttempts===null)return save("manual_review",{reason:"compact_retry_state_unknown",requiresReview:true,wakeOn:"manual_review"});
      if(!candidate.compacted&&!state?.compactionTurnId&&compactAttempts>=COMPACT_MAX_ATTEMPTS)return save("compact_failed",{reason:"compact_retry_exhausted",compactRetryExhausted:true,nextAttemptAt:null,wakeOn:"manual_review"});
      if(!candidate.compacted && !state?.compactionTurnId) {
        const commandSourceTurnId=snapshot.turns?.[0]?.id;
        writeJson(path.join(this.root,"pending",hash(id)+".json"),pending);
        save("preparing_command",{goalBefore:goalEvidence(beforeGoal),failedCompactionTurnId:candidate.failedCompactionTurnId||null,historicalEmptyTurnIds:candidate.historicalEmptyTurnIds||null,commandAttempted:false,commandOwnerPid:process.pid,reason:null,composerAttempts:null,composerMatches:null,compactAttemptedChannel:null,compactChannel:null,compactReconciled:false,compactAttemptCount:compactAttempts});
        let attemptRecorded=false;
        const recordCompactAttempt=channel=>{
          if(attemptRecorded)return;
          const current=Number.isSafeInteger(state?.compactAttemptCount)?state.compactAttemptCount:compactAttempts||0;
          const next=current+1;
          if(next>COMPACT_MAX_ATTEMPTS)throw new Error("compact_retry_exhausted");
          try{save("command_pending",{commandAttempted:true,compactAttemptCount:next,...(channel?{compactAttemptedChannel:channel}:{})});}
          catch(error){error.compactAttemptPersistenceFailed=true;throw error;}
          attemptRecorded=true;
        };
        const rollbackCompactAttempt=()=>{
          if(!attemptRecorded)return;
          attemptRecorded=false;
          save("command_pending",{commandAttempted:false,compactAttemptCount:compactAttempts,compactAttemptedChannel:null});
        };
        try {
          const command=await this.deps.compact(snapshot,this.config,{expectedGoal:beforeGoal,scopeTurnId:candidate.interruptionId,onCommandAttempt:info=>recordCompactAttempt(info?.channel)});
          if(command?.commandAttempted===true||command?.reconciled===true&&command.channel!=="external")recordCompactAttempt(command.channel);
          if(command&&Object.hasOwn(command,"channel"))save(state.status,{compactChannel:command.channel,compactReconciled:command.reconciled===true});
          if(state.status==="preparing_command"){
            if(command?.reconciled!==true&&command?.channel!=="external")recordCompactAttempt(command?.channel);
            save("command_pending",{commandAttempted:command?.reconciled?state.commandAttempted===true:true});
          }
        } catch(error) {
          if(error.scopeResult)return error.scopeResult;
          const confirmedUnsent=!attemptRecorded&&(error.delivery==="not_sent"||error.delivery!=="unknown"&&error.commandAttempted===false);
          if(confirmedUnsent)rollbackCompactAttempt();
          else if(!error.compactAttemptPersistenceFailed&&(error.commandAttempted===true||error.delivery==="unknown"||(!error.safeToRetry&&error.commandAttempted!==false)))recordCompactAttempt(error.channel);
          const retryable=confirmedUnsent||error.safeToRetry;
          if(retryable)writeJson(path.join(this.root,"pending",hash(id)+".json"),pending);
          return save(retryable?"deferred":"compact_unconfirmed",{reason:error.message,commandAttempted:error.commandAttempted??(retryable?false:undefined),composerAttempts:error.composerAttempts,composerMatches:error.composerMatches});
        }
        if(this.deps.observeCompact) {
          let observed;
          try{observed=await this.deps.observeCompact(id,commandSourceTurnId,this.config,{onStarted:info=>{
            save("compact_started",{compactionTurnId:info.compactionTurnId,compactStartedAt:info.compactStartedAt,compactObservationReady:false});
            if(needsTest)parallelGate=testGoal(info.snapshot).catch(error=>({passed:false,reason:error.message}));
            return {completion:parallelGate};
          }});}catch(error){observed={status:"compact_unconfirmed",reason:error.message};}
          if(observed.status!=="healthy") {
            if(parallelGate)await parallelGate;
            const exhausted=state.compactAttemptCount>=COMPACT_MAX_ATTEMPTS;
            return save(observed.status,{reason:exhausted?"compact_retry_exhausted":observed.reason,compactRetryExhausted:exhausted,requiresReview:exhausted||observed.status==="compact_unconfirmed",nextAttemptAt:exhausted?null:undefined,wakeOn:exhausted?"manual_review":undefined,compactObservationReady:false});
          }
          snapshot=observed.snapshot;candidate.compactionTurnId=observed.compactionTurnId;
          save("compact_observed",{compactionTurnId:observed.compactionTurnId,compactObservationReady:true,compactObservationSeconds:this.config.compactObservationSeconds});
        } else {
          await this.deps.wait(id,this.config.completionTimeoutSeconds*1000);
          snapshot=await this.deps.read(id);
          incomplete=evidencePending(snapshot);if(incomplete)return incomplete;
          const completed=snapshot.turns?.[0];
          if(!isCompact(completed) || completed.id===commandSourceTurnId){const exhausted=state.compactAttemptCount>=COMPACT_MAX_ATTEMPTS;return save("compact_unconfirmed",{reason:exhausted?"compact_retry_exhausted":undefined,compactRetryExhausted:exhausted,requiresReview:exhausted,nextAttemptAt:exhausted?null:undefined,wakeOn:exhausted?"manual_review":undefined});}
          candidate.compactionTurnId=completed.id;
          save("compacted",{compactionTurnId:completed.id,compactionItemId:completed.items.find(i=>i.type==="contextCompaction").id});
        }
      } else if(candidate.compactionTurnId)save(candidate.compacted?"compacted":"compact_observed",{compactionTurnId:candidate.compactionTurnId,goalBefore:state?.goalBefore||goalEvidence(beforeGoal)});
      let currentGoal=await this.deps.goal(id);
      if(this.config.resumeGoalAfterCompact && beforeGoal && ["paused","blocked"].includes(beforeGoal.status)) {
        if(!sameGoal(beforeGoal,currentGoal))return save("goal_changed");
        if(["paused","blocked"].includes(currentGoal.status)) {
          const tested=await (parallelGate||testGoal(snapshot));
          if(tested.scopeResult)return tested.scopeResult;
          if(!tested.passed)return save(tested.pending?"goal_test_pending":tested.deferred?"deferred":tested.reason==="goal_changed"?"goal_changed":"goal_test_failed",{reason:tested.reason,cached:tested.cached});
          currentGoal=await this.deps.goal(id);
          if(!sameGoal(beforeGoal,currentGoal))return save("goal_changed");
          const fresh=await this.deps.read(id);
          excluded=await scope(fresh,candidate.interruptionId,true);if(excluded)return excluded;
          incomplete=evidencePending(fresh);if(incomplete)return incomplete;
          if(fresh.turns?.[0]?.id!==state.compactionTurnId)return save("changed");
          if(fresh.thread.status?.type==="systemError" || fresh.turns[0].error || ["failed","interrupted"].includes(fresh.turns[0].status))return save("compact_failed",{reason:fresh.turns[0].error?.message||"compact_failed"});
          if(fresh.thread.status?.type==="active" && !(state.compactObservationReady && isExpectedCompact(fresh,state.compactionTurnId)))return save("changed");
          if(fresh.thread.model!==sourceModel || fresh.thread.reasoningEffort!==sourceEffort)return save("goal_test_changed");
          if(this.deps.config) {
            const current=this.deps.config();
            if(!current.enabled)return save("disabled");
            if(hash(JSON.stringify(current.goalTest))!==hash(JSON.stringify(this.config.goalTest)))return save("goal_test_changed");
          }
          try {
            save("resume_pending",{resumeAttempted:false,resumeDelivery:"not_sent",resumeOwnerPid:process.pid,reason:null});
            const resumed=await this.deps.resume(snapshot,this.config,{expectedGoal:beforeGoal,scopeTurnId:candidate.interruptionId,onCommandAttempt:info=>save("resume_pending",{resumeAttempted:true,resumeDelivery:"unknown",...(info?.channel?{resumeAttemptedChannel:info.channel}:{})})});
            save(state.status,{resumeDelivery:resumed?.reconciled?"reconciled":"acknowledged",...(resumed&&Object.hasOwn(resumed,"channel")?{resumeChannel:resumed.channel,resumeReconciled:resumed.reconciled===true}:{})});
          }catch(error){
            if(error.scopeResult)return error.scopeResult;
            const after=await this.deps.goal(id);
            if(!sameGoal(beforeGoal,after) || !["active","complete"].includes(after.status)) {
              if(error.safeToRetry)writeJson(path.join(this.root,"pending",hash(id)+".json"),pending);
              return save(error.safeToRetry?"deferred":"resume_unconfirmed",{reason:error.message,resumeDelivery:error.safeToRetry?"not_sent":"unknown"});
            }
          }
        }
        currentGoal=await this.deps.goal(id);
        if(!sameGoal(beforeGoal,currentGoal))return save("goal_changed");
        if(!["active","complete"].includes(currentGoal.status))return save("resume_unconfirmed");
      }
      fs.rmSync(path.join(this.root,"pending",hash(id)+".json"),{force:true});
      return save("recovered",{goalId:currentGoal?.goal_id||null,goalStatus:currentGoal?.status||null,goalAfter:goalEvidence(currentGoal)});
    } finally {if(parallelGate)await parallelGate;release();try{await sessionLease?.release?.();}catch(error){this.deps.log({event:"session_lease_release_failed",id,reason:error.message});}}
  }
}
function goalEvidence(goal) {return goal?{goalId:goal.goal_id,objectiveHash:hash(goal.objective),tokenBudget:goal.token_budget,tokensUsed:goal.tokens_used,timeUsedSeconds:goal.time_used_seconds}:null;}
function matchesGoalEvidence(saved,goal) {const current=goalEvidence(goal);return !!saved && !!current && current.goalId===saved.goalId && current.objectiveHash===saved.objectiveHash && current.tokenBudget===saved.tokenBudget && current.tokensUsed>=saved.tokensUsed && (saved.timeUsedSeconds==null || current.timeUsedSeconds>=saved.timeUsedSeconds);}
function sameGoal(before,after) {return after && before.goal_id===after.goal_id && before.objective===after.objective && before.token_budget===after.token_budget && after.tokens_used>=before.tokens_used && (before.time_used_seconds==null || after.time_used_seconds>=before.time_used_seconds);}
class Scheduler {
  constructor(scan,config,timers=globalThis) {this.scan=scan;this.config=config;this.timers=timers;this.now=timers.now||(()=>performance.now());this.stopped=false;this.cancelTimer=null;}
  async start() {this.stopped=false;await this.tick();}
  async tick() {
    if(this.stopped)return;
    const startedAt=this.now();
    try {const config=this.config();if(config.enabled && config.scanEnabled)await this.scan();}
    finally {if(!this.stopped){const interval=Math.ceil(this.config().scanIntervalSeconds*1000),remaining=interval-(this.now()-startedAt);this.cancelTimer=scheduleTimeout(()=>this.tick(),Math.ceil(remaining>0?remaining:interval),this.timers);}}
  }
  stop() {this.stopped=true;this.cancelTimer?.();}
}
module.exports={goalEvidence,sourceFingerprint,matchesGoalEvidence,defaults,matches,matchBatches,httpStatus,hookStatus,classify,Recovery,Scheduler,hash,writeJson,readJson,acquireLock,isCompact,isFailedCompact,isEmptyInterrupted,sameGoal,canRetryTest,COMPACT_MAX_RETRIES,COMPACT_MAX_ATTEMPTS,compactAttemptsOf};
