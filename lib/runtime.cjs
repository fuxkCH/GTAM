const fs=require("node:fs");
const path=require("node:path");
const {DatabaseSync}=require("node:sqlite");
const {AppClient}=require("./app-client.cjs");
const desktop=require("./desktop.cjs");
const control=require("./control-command.cjs");
const {executeWithFallback}=require("./control-route.cjs");
const {runGoalTest,isCommittedTestResult,readTestTranscript}=require("./goal-test.cjs");
const {deleteOwnedTest}=require("./test-chat-cleanup.cjs");
const {appendRecord,pendingTestRecords}=require("./test-records.cjs");
const {registeredOwner,reconcileCreation}=require("./test-ownership.cjs");
const {waitForIdle,scheduleTimeout}=require("./thread-events.cjs");
const {observeCompact}=require("./compact-observation.cjs");
const {publishStatus}=require("./recovery-status.cjs");
const {recordProjectFailure}=require("./project-failure-record.cjs");
const {GoalInspector}=require("./goal-inspection.cjs");
const {connectivityPending,isNetworkPolicy}=require("./connectivity-recovery.cjs");
const {classify,sourceFingerprint,matchesGoalEvidence,Recovery,readJson,writeJson,hash,sameGoal,isCompact,isFailedCompact,isEmptyInterrupted,acquireLock}=require("./recovery.cjs");
const {listTasks,acquireLease,validOwner,leaseFile}=require("./task-state.cjs");
const {inspectOwner,findStandaloneControlOwner}=require("./control-owner.cjs");
const {config,configPath}=require("./config.cjs");
const {MAX_WAIT_SECONDS}=require("./exception-policy.cjs");
const {threadEligibility,readThreadIndex,checkThreadScope}=require("./thread-eligibility.cjs");
const codexHome=process.env.CODEX_HOME||path.join(process.env.USERPROFILE,".codex");
const dataRoot=process.env.COMPACT_TRIGGER_DATA||path.join(process.env.LOCALAPPDATA,"Codex/plugins/compact-on-trigger");
const writerVersion=require("../.codex-plugin/plugin.json").version;
let processOwnerPromise;
async function processOwnerIdentity(timeoutMs=1000){
 if(!processOwnerPromise)processOwnerPromise=inspectOwner(process.pid,undefined,timeoutMs).then(result=>{const owner=result?.ok&&Array.isArray(result.chain)?result.chain[0]:null;if(!validOwner(owner))throw new Error("lease_owner_identity_unavailable");return owner;}).catch(error=>{processOwnerPromise=null;throw error;});
 return processOwnerPromise;
}
function goal(id) {
  const file=path.join(codexHome,"goals_1.sqlite");if(!fs.existsSync(file))return null;
  const db=new DatabaseSync(file,{readOnly:true});
  try{return db.prepare("SELECT goal_id, objective, status, token_budget, tokens_used, time_used_seconds FROM thread_goals WHERE thread_id=?").get(id)||null;}finally{db.close();}
}
function callerId() {
  const file=path.join(codexHome,"state_5.sqlite");
  if(!fs.existsSync(file)){if(process.env.CODEX_THREAD_ID)return process.env.CODEX_THREAD_ID;throw new Error("caller_context_unavailable");}
  const state=new DatabaseSync(file,{readOnly:true});
  try {
    const exists=state.prepare("SELECT id FROM threads WHERE id=? AND archived=0");
    if(process.env.CODEX_THREAD_ID && exists.get(process.env.CODEX_THREAD_ID))return process.env.CODEX_THREAD_ID;
    const context=readJson(path.join(dataRoot,"context.json"));if(context?.sessionId && exists.get(context.sessionId))return context.sessionId;
    const goals=path.join(codexHome,"goals_1.sqlite");if(!fs.existsSync(goals))throw new Error("caller_context_unavailable");
    const db=new DatabaseSync(goals,{readOnly:true});
    try {for(const row of db.prepare("SELECT thread_id FROM thread_goals ORDER BY updated_at_ms DESC").all())if(exists.get(row.thread_id))return row.thread_id;} finally{db.close();}
    throw new Error("caller_context_unavailable");
  } finally{state.close();}
}
function log(value) {
  fs.mkdirSync(dataRoot,{recursive:true});
  const file=path.join(dataRoot,"activity.jsonl");
  // Keep recent diagnostic metadata, without chat text or goal objectives.
  const old=fs.existsSync(file)?fs.readFileSync(file,"utf8").trim().split("\n").slice(-199):[];
  fs.writeFileSync(file,[...old,JSON.stringify({at:new Date().toISOString(),...value})].join("\n")+"\n");
}
async function readRecoveryText(id,turnId,home=codexHome,{signal}={}){
  signal?.throwIfAborted();
  const db=new DatabaseSync(path.join(home,"state_5.sqlite"),{readOnly:true});let file;
  try{file=db.prepare("SELECT rollout_path FROM threads WHERE id=?").get(id)?.rollout_path;}finally{db.close();}
  if(!file)throw new Error("source_transcript_unavailable");
  const stream=fs.createReadStream(file,{encoding:"utf8",signal}),lines=require("node:readline").createInterface({input:stream,crlfDelay:Infinity}),texts=[];let session=false,started=false;
  try{for await(const line of lines){
    signal?.throwIfAborted();
    if(!line)continue;let row;try{row=JSON.parse(line);}catch{throw new Error("source_transcript_invalid");}
    if(row.type==="session_meta"){if(session||row.payload?.id!==id)throw new Error("source_transcript_session_mismatch");session=true;}
    if(row.type==="event_msg"&&row.payload?.type==="task_started"){if(started)throw new Error("source_transcript_turn_incomplete");started=row.payload.turn_id===turnId;}
    if(!started)continue;
    if(!session)throw new Error("source_transcript_session_mismatch");
    if(row.type==="turn_context"&&row.payload?.turn_id!==turnId)throw new Error("source_transcript_turn_mismatch");
    if(row.type==="response_item"&&row.payload?.type==="message"&&row.payload.role==="assistant"){
      if(!Array.isArray(row.payload.content)||row.payload.content.some(item=>item.type!=="output_text"||typeof item.text!=="string"))throw new Error("source_transcript_text_invalid");texts.push(row.payload.content.map(item=>item.text).join(""));
    }
    if(row.type==="event_msg"&&row.payload?.type==="task_complete"){if(row.payload.turn_id!==turnId||!texts.length)throw new Error("source_transcript_turn_mismatch");return texts.join("\n");}
  }throw new Error("source_transcript_turn_incomplete");}finally{lines.close();stream.destroy();}
}
async function readRecoverySnapshot(app,id,{readSourceText=readRecoveryText,timeoutMs=app.timeoutMs??60000,now=()=>performance.now()}={}) {
  const args={threadId:id,turnLimit:2,itemLimit:100,maxOutputCharsPerItem:2000};
  const deadline=now()+Math.min(timeoutMs,MAX_WAIT_SECONDS*1000),controller=new AbortController();
  const remaining=()=>{controller.signal.throwIfAborted();const value=deadline-now();if(value<=0)throw new Error("source_read_timeout");return Math.ceil(value);};
  const readPage=async params=>{const value=await app.call("read_thread",params,{timeoutMs:remaining(),signal:controller.signal});remaining();return value;};
  let snapshot,cancelTimer;const seen=new Set(),turnsSeen=new Set();
  const load=async()=>{
  snapshot=await readPage(args);
  if(snapshot?.thread?.id!==id||!Array.isArray(snapshot.turns))throw new Error("source_session_mismatch");
  if(snapshot.thread.status?.type==="active")return snapshot;
  const onlyRecoveryWrappers=()=>{const turns=isCompact(snapshot.turns?.[0])?snapshot.turns.slice(1):snapshot.turns||[];return turns.length>0&&turns.every(turn=>isFailedCompact(turn)||isEmptyInterrupted(turn));};
  let processed=0;
  for(;;){
    while(processed<snapshot.turns.length){
      remaining();const turn=snapshot.turns[processed++];
      if(turnsSeen.has(turn.id))throw new Error("source_turn_repeated");turnsSeen.add(turn.id);if(!turn.id||!Array.isArray(turn.items))throw new Error("source_items_missing");
      const cursors=new Set(),itemIds=new Set(turn.items.map(item=>item.id).filter(Boolean));
      while(turn.nextItemCursor){
        const cursor=turn.nextItemCursor;if(cursors.has(cursor))throw new Error("source_item_cursor_repeated");cursors.add(cursor);
        const older=await readPage({threadId:id,itemCursor:cursor,itemLimit:100,maxOutputCharsPerItem:2000});
        if(older.threadId!==id||older.turnId!==turn.id)throw new Error("source_item_page_changed");
        if(!Array.isArray(older.items)||!older.items.length)throw new Error("source_items_missing");
        for(const item of older.items){if(item.id&&itemIds.has(item.id))throw new Error("source_items_repeated");if(item.id)itemIds.add(item.id);}
        turn.items.unshift(...older.items);turn.nextItemCursor=older.nextItemCursor;
        await new Promise(resolve=>setImmediate(resolve));
      }
      if(turn.hasMoreItems||turn.itemsTruncated)throw new Error("source_items_missing");
      if(turn.items.some(item=>item.type==="agentMessage"&&(item.truncated||item.textTruncated||item.text?.truncated))){turn.evidenceText=await readSourceText(id,turn.id,undefined,{signal:controller.signal});remaining();if(typeof turn.evidenceText!=="string")throw new Error("source_text_unavailable");}
    }
    if(!onlyRecoveryWrappers()||!snapshot.page?.hasMore)break;
    const cursor=snapshot.page.nextCursor;if(!cursor||seen.has(cursor))throw new Error("source_history_cursor_invalid");seen.add(cursor);
    const older=await readPage({...args,cursor});
    if(older.thread?.id!==id)throw new Error("source_session_mismatch");
    if(older.thread.status?.type==="active"){snapshot.thread.status=older.thread.status;return snapshot;}
    if(!Array.isArray(older.turns)||!older.turns.length||older.turns.some(turn=>turnsSeen.has(turn.id)))throw new Error("source_history_page_invalid");
    snapshot.page=older.page;snapshot.turns.push(...older.turns);
    await new Promise(resolve=>setImmediate(resolve));
  }
  snapshot.evidence={completeness:"complete"};return snapshot;
  };
  // All pages and exact raw text share the existing AppClient read budget.
  const expired=new Promise((resolve,reject)=>{cancelTimer=scheduleTimeout(()=>{const error=new Error("source_read_timeout");controller.abort(error);reject(error);},Math.ceil(Math.max(0,deadline-now())));});
  try{return await Promise.race([load(),expired]);}
  catch(error){return {...snapshot,thread:snapshot?.thread||{id},turns:snapshot?.turns||[],evidence:{completeness:"unknown",reason:error.message}};}
  finally{cancelTimer();}
}
function createRuntime(sessionId=callerId(),settings=config()) {
  const app=new AppClient(sessionId);
  const read=id=>readRecoverySnapshot(app,id);
  const wait=(id,timeoutMs)=>waitForIdle(target=>app.call("read_thread",{threadId:target,includeTurns:false}),id,{timeoutMs,root:codexHome});
  const report=(state,thread)=>{
    let record,error;
    const language=settings.settingsUi?.language||"auto";
    if(state.goalTest||state.test){
      require('./test-results.cjs').openTestResults(app,dataRoot,state.id,{state,language,automatic:true,timeoutMs:settings.uiTimeoutSeconds*1000})
        .catch(error=>log({event:'test_results_panel_failed',id:state.id,reason:error.message}));
    }
    try{record=recordProjectFailure(state,thread,language);}catch(failure){error=failure.message;log({event:"project_record_failed",id:state.id,reason:error});}
    return publishStatus({...state,projectFailureRecord:record?.file,projectRecordError:error},dataRoot,{language,notificationDurationSeconds:settings.notificationDurationSeconds,onError:error=>log({event:"result_notification_failed",reason:error.message})});
  };
  const deps={read,goal,wait,log,config,report,writerVersion,threadEligibility:(id,options)=>threadEligibility(codexHome,id,options),commandScopedDesktopLock:true,acquireSessionLease:async file=>acquireLease(file,{owner:await processOwnerIdentity(settings.uiTimeoutSeconds*1000),writerVersion}),acquireModelTestLease:async({existing,sourceThreadId,requestKey,retryCreation=false}={})=>{
      const lease=await acquireLease(leaseFile(dataRoot,"model-test"),{owner:await processOwnerIdentity(settings.uiTimeoutSeconds*1000),writerVersion});if(!lease)return null;
      try{
        for(let pending of pendingTestRecords(dataRoot)){
          if(pending.intent){
            if(existing?.threadId&&existing.creationId===pending.intent.creationId&&sourceThreadId===pending.intent.sourceThreadId)continue;
            const ownRequest=!!requestKey&&requestKey===pending.intent.requestKey&&sourceThreadId===pending.intent.sourceThreadId;
            let found,reason;
            try{found=await reconcileCreation(app,pending.intent,{readTranscript:id=>readTestTranscript(id,codexHome)});}catch(error){reason=error.message;}
            if(!found){
              if(ownRequest&&!retryCreation)throw new Error("model_test_creation_unknown"+(reason?": "+reason:""));
              // Retain the intent for later reconciliation without occupying other attempts.
              if(ownRequest)lease.retryCreation=true;
              continue;
            }
            const creation={...pending.intent,type:"created",threadId:found.receipt.threadId,creation:{...found.receipt,title:pending.intent.title},reconciledFrom:"native-delegation",creationReceiptHash:found.receiptHash};appendRecord(creation,dataRoot);pending={creation,threadId:creation.threadId};
          }
          const creation=pending.creation,context=Object.fromEntries(['sourceThreadId','callerThreadId','settingsHash','promptHash','model','reasoningEffort'].map(key=>[key,creation[key]]));
          if(registeredOwner(creation.creation,creation,context))throw new Error("model_test_occupancy_unknown");
          if(sourceThreadId===creation.sourceThreadId&&(existing?.threadId===pending.threadId||requestKey&&requestKey===creation.requestKey))continue;
          let snapshot;try{snapshot=await app.call("read_thread",{threadId:pending.threadId,turnLimit:1,itemLimit:1,maxOutputCharsPerItem:0});}catch{throw new Error("model_test_occupancy_unknown");}
          if(snapshot?.thread?.id!==pending.threadId)throw new Error("model_test_occupancy_unknown");
          if(snapshot.thread.status?.type==="active")throw new Error("model_test_pending");
          if(!['completed','failed','interrupted'].includes(snapshot.turns?.[0]?.status))throw new Error("model_test_occupancy_unknown");
          appendRecord({...context,type:"observation",at:new Date().toISOString(),threadId:pending.threadId,lifecycle:"completed",reason:"test_inactive_confirmed"},dataRoot);
        }
        return lease;
      }catch(error){await lease.release();throw error;}
    },goalTest:(snapshot,testSettings,options)=>runGoalTest(app,snapshot,testSettings,{
      ...options,
      markReadTest:({threadId,hostId})=>app.call("set_thread_read_state",{threadId,read:true,source:"codex",hostId:hostId||"local"}),
      deleteTest:request=>deleteOwnedTest(app,codexHome,request,{timeoutMs:settings.uiTimeoutSeconds*1000})
    }),
    observeCompact:(id,interruption,settings,options)=>observeCompact(read,id,interruption,settings,{...options,root:codexHome}),
    compact:(snapshot,settings,options)=>route(snapshot,settings,"compact",options),
    resume:async(snapshot,settings,options)=>{
      const id=snapshot.thread.id;
      // Observe committed goal state after semantic Invoke, without resending it.
      let changed;
      const pending=new Promise(resolve=>changed=resolve);
      const watcher=fs.watch(codexHome,(event,file)=>{
        if(file?.startsWith("goals_1.sqlite") && !["paused","blocked"].includes(goal(id)?.status))changed();
      });
      let timer;
      try {
        const receipt=await route(snapshot,settings,"resume",options);
        if(["paused","blocked"].includes(goal(id)?.status))await Promise.race([pending,new Promise(resolve=>timer=scheduleTimeout(resolve,Math.ceil(settings.uiTimeoutSeconds*1000)))]);
        if(receipt.channel==='desktop'){
          const after=goal(id);
          if(!sameGoal(options.expectedGoal,after)||!['active','complete'].includes(after.status)){
            throw Object.assign(new Error('control_goal_receipt_unconfirmed'),{commandAttempted:true,safeToRetry:false});
          }
          return {...receipt,confirmed:true,goalId:after.goal_id,status:after.status};
        }
        return receipt;
      } finally {watcher.close();timer?.();}
    }
  };
  // Native Goal control targets the current Goal bound to the verified thread.
  const nativeOwner=process.env.GTAM_STANDALONE_CHILD==="1"?{find:options=>findStandaloneControlOwner({...options,runtimeFile:path.join(dataRoot,"standalone-runtime.json"),pipe:process.env.CODEX_APP_TOOLS_PIPE_PATH})}:undefined;
  const route=(snapshot,settings,action,options={})=>executeWithFallback({read,goal,log,
    native:(snapshot,settings,action,options)=>control.command(deps,codexHome,snapshot,settings,action,options,nativeOwner),
    desktop:async(snapshot,settings,action,options)=>{
      const release=acquireLock(path.join(dataRoot,"desktop.lock"));
      if(!release)throw Object.assign(new Error("desktop_busy"),{safeToRetry:true,commandAttempted:false});
      try{return await desktop.command(app,snapshot,settings,action,options);}finally{release();}
    }
  },snapshot,settings,action,{...options,beforeAction:async()=>{
    const result=await checkThreadScope(dataRoot,snapshot.thread.id,deps,{snapshot,turnId:options.scopeTurnId||snapshot.turns?.[0]?.id,settings:deps.config?await deps.config():settings},true);
    if(result)throw Object.assign(new Error(result.reason),{scopeResult:result,delivery:'not_sent',commandAttempted:false,safeToRetry:false});
    await options.beforeAction?.();
  }});
  // GoalInspector uses dedicated actions so pause is separate from recovery resume.
  deps.pauseGoal=(snapshot,settings,options)=>route(snapshot,settings,"pause",options);
  deps.resumeGoal=deps.resume;
  deps.resumeConnectivity=async(snapshot,settings,{expectedGoal,proof,onCommandAttempt})=>{
    const id=snapshot.thread.id;
    const reject=reason=>{throw Object.assign(new Error(reason),{delivery:'not_sent',commandAttempted:false,safeToRetry:true});};
    const ownedPause=expectedGoal.status==='paused'&&proof?.pauseReceipt?.confirmed===true&&proof.pauseReceipt.goalId===expectedGoal.goal_id;
    if(proof?.kind!=='connectivity'||proof.sourceThreadId!==id||
       !matchesGoalEvidence(proof.goal,expectedGoal)||!['network','service'].includes(proof.policyType)||
       expectedGoal.status!=='blocked'&&!ownedPause||
       !Number.isFinite(Date.parse(proof.dueAt))||Date.parse(proof.dueAt)>(deps.now?.()??Date.now()))reject('exception_proof_invalid');
    async function verify(){
      const current=await deps.read(id),preferences=await deps.config(),target=await deps.goal(id);
      const failed=current.turns?.[0],status=current.thread.status?.type;
      const stopped=['idle','notLoaded'].includes(status)||(status==='systemError'&&Boolean(failed?.error));
      if(current.evidence&&current.evidence.completeness!=='complete'||
         !sameGoal(expectedGoal,target)||target.status!==expectedGoal.status||
         target.token_budget!=null&&target.tokens_used>=target.token_budget||
         current.thread.id!==id||current.thread.hostId!=='local'||!stopped||
         current.thread.cwd!==snapshot.thread.cwd||current.thread.model!==snapshot.thread.model||
         current.thread.reasoningEffort!==snapshot.thread.reasoningEffort||
         failed?.id!==proof.interruptionId||sourceFingerprint(current)!==proof.sourceFingerprint)reject('exception_recovery_context_changed');
      const policy=preferences.exceptionPolicies?.[proof.policyType];
      if(!preferences.enabled||!policy?.enabled||hash(JSON.stringify(policy))!==proof.policyFingerprint||
         policy.action!==(proof.policyType==='network'?'backoff_iq':'fixed_iq'))reject('exception_settings_changed');
      if(!ownedPause){
        const event=classify(current,target,preferences)?.exception;
        if(!isNetworkPolicy(event)||event.type!==proof.policyType||failed.status!=='failed')reject('exception_recovery_context_changed');
      }
    }
    await verify();
    const execution=settings.exceptionPolicies[proof.policyType].execution;
    return deps.resume(snapshot,{...settings,...execution},{expectedGoal,exceptionSourceFingerprint:proof.sourceFingerprint,onCommandAttempt:async info=>{
      await verify();
      await onCommandAttempt(info);
    }});
  };
  deps.supportsException=isNetworkPolicy;
  deps.resumeException=async(snapshot,settings,{expectedGoal,proof,onCommandAttempt})=>{
    const id=snapshot.thread.id;
    const reject=reason=>{throw Object.assign(new Error(reason),{delivery:'not_sent',commandAttempted:false,safeToRetry:true});};
    if(proof?.kind!=='exception'||proof.sourceThreadId!==id||!['network','service'].includes(proof.policyType)||
       !matchesGoalEvidence(proof.goal,expectedGoal)||expectedGoal.status!=='blocked'||
       !Number.isFinite(Date.parse(proof.dueAt))||Date.parse(proof.dueAt)>(deps.now?.()??Date.now()))reject('exception_proof_invalid');
    async function verify(){
      const current=await deps.read(id),preferences=await deps.config(),target=await deps.goal(id);
      const event=classify(current,target,preferences)?.exception;
      // A terminal HTTP failure can leave a loaded thread in systemError.
      const failed=current.turns?.[0];
      const status=current.thread.status?.type;
      const stopped=['idle','notLoaded'].includes(status)||(status==='systemError'&&Boolean(failed?.error));
      if(!sameGoal(expectedGoal,target)||target.status!=='blocked'||
         target.token_budget!=null&&target.tokens_used>=target.token_budget||
         current.thread.hostId!=='local'||!stopped||
         failed?.id!==proof.interruptionId||failed?.status!=='failed'||
         sourceFingerprint(current)!==proof.sourceFingerprint)reject('exception_recovery_context_changed');
      if(!preferences.enabled||event?.status!=='selected'||!deps.supportsException(event)||event.fingerprint!==proof.policyFingerprint||
         hash(JSON.stringify(preferences.goalTest))!==proof.testSettingsFingerprint)reject('exception_settings_changed');
      if(!proof.test?.passed||!deps.validateGoalTestResult(proof.test,current,preferences.goalTest))reject('test_result_not_committed');
    }
    await verify();
    const execution=settings.exceptionPolicies[proof.policyType].execution;
    return deps.resume(snapshot,{...settings,...execution},{expectedGoal,exceptionSourceFingerprint:proof.sourceFingerprint,onCommandAttempt:async info=>{
      await verify();
      await onCommandAttempt(info);
    }});
  };
  // Pause needs a native owner. A verified GTAM pause can also resume through Desktop.
  deps.goalControlAvailable=(snapshot,settings,options)=>options.action==='resume'||control.probeGoalControl(deps,codexHome,snapshot,settings,options.action,options,nativeOwner);
  const engine=new Recovery(settings,dataRoot,deps);
  deps.validateGoalTestResult=isCommittedTestResult;
  async function ids({includeActive=false}={}) {
    const preferences=deps.config?await deps.config():settings,index=readThreadIndex(codexHome,preferences);
    const found=new Set(),persisted=new Set(),active=new Set();let cursor;
    do {
      const page=await app.call("list_threads",{mode:"history",source:"codex",hostId:"local",archived:false,limit:50,...(cursor?{cursor}:{})});
      for(const thread of page.threads||[]){
        if(thread.status?.type==="active")active.add(thread.id);
        if(thread.status?.type!=="active"||includeActive&&goal(thread.id))found.add(thread.id);
      }
      cursor=page.nextCursor;
    } while(cursor);
    const pending=path.join(dataRoot,"pending");
    if(fs.existsSync(pending))for(const name of fs.readdirSync(pending))if(name.endsWith(".json")){const job=readJson(path.join(pending,name));if(job?.id){found.add(job.id);persisted.add(job.id);}}
    for(const task of listTasks(dataRoot))if(task.sourceThreadId&&!['resolved','superseded','manual_review'].includes(task.phase)){found.add(task.sourceThreadId);persisted.add(task.sourceThreadId);}
    const inspectionDirectory=path.join(dataRoot,"inspection");
    if(fs.existsSync(inspectionDirectory))for(const name of fs.readdirSync(inspectionDirectory)){if(!name.endsWith(".json"))continue;try{const id=decodeURIComponent(name.slice(0,-5));found.add(id);persisted.add(id);}catch{}}
    const eligible=[];
    for(const id of found){
      const eligibility=await deps.threadEligibility(id,{settings:preferences,index,checkAge:true,...(active.has(id)?{snapshot:{thread:{status:{type:'active'}}}}:{})});
      if(eligibility.eligible)eligible.push(id);
      else if(persisted.has(id))await checkThreadScope(dataRoot,id,deps,{settings:preferences,index,checkAge:true});
    }
    return eligible;
  }
  const goalInspector=new GoalInspector({
    root:dataRoot,
    config:()=>deps.config?deps.config():settings,
    listIds:async options=>(await ids(options)).filter(id=>!connectivityPending(dataRoot,id)),
    checkScope:(id,snapshot,leased=false)=>checkThreadScope(dataRoot,id,deps,{snapshot,settings:deps.config?deps.config():settings},leased),
    read,
    goal,
    goalTest:(snapshot,testSettings,options)=>deps.goalTest(snapshot,testSettings,options),
    validateGoalTestResult:(result,snapshot,testSettings)=>deps.validateGoalTestResult?.(result,snapshot,testSettings),
    acquireSessionLease:async id=>{
      const lease=await deps.acquireSessionLease(leaseFile(dataRoot,id),{kind:"goal_inspection",sourceThreadId:id});
      if(lease&&connectivityPending(dataRoot,id)){await lease.release();return null;}
      return lease;
    },
    report,
    log
  });
  async function inspect(){goalInspector.pauseGoal=deps.pauseGoal;goalInspector.resumeGoal=deps.resumeGoal;goalInspector.goalControlAvailable=deps.goalControlAvailable;const result=await goalInspector.scan();log({event:"goal_inspection",results:result});return result;}
  async function scan({inspect=false,retryTasks=null,registerOnly=false}={}) {
    let result=[];
    const selected=retryTasks?[...new Set(retryTasks.map(task=>task.sourceThreadId).filter(Boolean))]:await ids({includeActive:inspect});
    for(const id of selected) {
      try {
        if(inspect){
          const snapshot=await read(id);
          if(snapshot.evidence&&snapshot.evidence.completeness!=="complete")result.push({id,status:"evidence_pending",reason:snapshot.evidence.reason});
          else{
            const candidate=require("./recovery.cjs").classify(snapshot,goal(id),settings);
            if(candidate?.exception?.status==='indeterminate')result.push({id,status:'evidence_pending',reason:candidate.exception.reason});
            else if(candidate&&candidate.exception?.status!=='disabled')result.push({id,title:snapshot.thread.title,...candidate});
          }
        }
        else {const job=readJson(path.join(dataRoot,"pending",hash(id)+".json"));const options={retryGoalTest:true,...(job?.stop?{stop:true,turnId:job.turnId,requestFailed:job.requestFailed===true}:{})};const status=await engine.recover(id,{...options,registerOnly:true});if(!["no_match","running","duplicate"].includes(status.status))result.push({id,...status});}
      }catch(error){result.push({id,status:"scan_error",reason:error.message});}
    }
    if(!inspect&&!registerOnly){
      const completed=[];
      for(const job of result){
        if(job.status!=="queued"){completed.push(job);continue;}
        try{const status=await engine.recover(job.id,job.options);if(!["no_match","running","duplicate"].includes(status.status))completed.push({id:job.id,...status});}
        catch(error){completed.push({id:job.id,status:"scan_error",reason:error.message});}
      }
      result=completed;
    }
    log({event:inspect?"scan_inspection":"scan_completed",candidateResults:result});return result;
  }
  return {app,engine,scan,inspect,goalInspector,read,goal,deps};
}
module.exports={config,configPath,dataRoot,codexHome,callerId,createRuntime,goal,log,readRecoverySnapshot,readRecoveryText};
