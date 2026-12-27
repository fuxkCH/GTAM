const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),os=require('node:os');
const {Recovery,hash,writeJson}=require('../lib/recovery.cjs');
const {normaliseConfig}=require('../lib/config.cjs');
const {listTasks,taskFile,readTask,writeTask,createTask}=require('../lib/task-state.cjs');

function fixture(t,type='service'){
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'GTAM-connectivity-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 const settings=normaliseConfig({enabled:true,postModelRequestHookEnabled:true,exceptionPolicies:{service:{enabled:true},network:{enabled:true}}});
 const snapshot={thread:{id:'source',cwd:root,hostId:'local',model:'model',reasoningEffort:'high',status:{type:'systemError'}},turns:[{id:'failed',status:'failed',items:[],error:type==='service'?{httpStatus:503,message:'HTTP 503'}:{code:'ECONNRESET',message:'Connection reset'}}]};
 const goal={goal_id:'goal',objective:'Keep the original task',status:'blocked',token_budget:100,tokens_used:10};
 let now=Date.parse('2026-12-07T02:00:00Z'),count=0;
 const calls=[],reports=[],deps={read:async()=>structuredClone(snapshot),goal:async()=>structuredClone(goal),config:()=>settings,now:()=>now,log:()=>{},report:value=>reports.push(structuredClone(value)),acquireSessionLease:async()=>({release:async()=>{}}),acquireModelTestLease:async()=>({release:async()=>{}})};
 deps.resumeConnectivity=async(source,config,options)=>{calls.push('resume');assert.equal(options.proof.kind,'connectivity');assert.equal(options.proof.test,undefined);await options.onCommandAttempt({channel:'native'});goal.status='active';snapshot.thread.status.type='active';return {confirmed:true,goalId:'goal',channel:'native'};};
 deps.pauseGoal=async(source,config,options)=>{calls.push('pause');await options.onCommandAttempt?.({channel:'native'});goal.status='paused';snapshot.thread.status.type='idle';return {confirmed:true,goalId:'goal',channel:'native'};};
 deps.goalTest=async(source,config,options)=>{calls.push('test');await options.onCreated({threadId:'test-'+(++count)});return {passed:true,threadId:'test-'+count,lifecycle:'completed'};};
 const engine=()=>new Recovery(settings,root,deps);
 return {root,settings,snapshot,goal,calls,reports,deps,engine,advance:seconds=>now+=seconds*1000,now:()=>now,
  online(){snapshot.thread.status.type='active';snapshot.turns.unshift({id:'working-'+now,status:'inProgress',items:[{id:'reply-'+now,type:'agentMessage',text:'Continuing the original task'}]});},
  fail(code=503){goal.status='blocked';snapshot.thread.status.type='systemError';snapshot.turns.unshift({id:'failed-'+now,status:'failed',completedAt:now/1000,items:[],error:typeof code==='number'?{httpStatus:code,message:'HTTP '+code}:{code,message:code}});}
 };
}
async function resume(f){const first=await f.engine().scanOne('source');assert.equal(first.status,'waiting_retry');f.advance(1);const result=await f.engine().scanOne('source');assert.equal(result.status,'connectivity_pending');assert.deepEqual(f.calls,['resume']);return result;}

for(const type of ['service','network'])test(type+' resumes before testing and confirms a real model response across scanner restarts',async t=>{
 const f=fixture(t,type);await resume(f);
 assert.equal((await f.engine().scanOne('source')).status,'connectivity_pending');assert.deepEqual(f.calls,['resume']);
 f.online();const result=await f.engine().scanOne('source');assert.equal(result.status,'recovered');assert.deepEqual(f.calls,['resume','test']);assert.equal(f.goal.status,'active');
 assert.equal((await f.engine().scanOne('source')).status,'duplicate');assert.deepEqual(f.calls,['resume','test']);
});

test('a stream failure committed during Hook wait follows the one-second connectivity path',async t=>{
 const f=fixture(t,'network');
 const error={message:'stream disconnected before completion: Upstream service temporarily unavailable'};
 const hook={session_id:'source',turn_id:'failed',hook_event_name:'PostModelRequest',status:'failed',error};
 f.goal.status='active';f.snapshot.thread.status.type='active';
 f.snapshot.turns=[{id:'failed',status:'inProgress',items:[]}];
 f.deps.wait=async()=>{
  f.snapshot.thread.status.type='systemError';f.goal.status='blocked';
  f.snapshot.turns[0]={id:'failed',status:'failed',items:[],error};
 };
 const scheduled=await f.engine().postModelRequest(hook);
 assert.equal(scheduled.status,'waiting_retry');
 assert.equal(Date.parse(scheduled.nextAttemptAt),f.now()+1000);
 assert.equal(listTasks(f.root).length,1);
 assert.deepEqual(f.calls,[]);
 f.advance(1);
 assert.equal((await f.engine().scanOne('source')).status,'connectivity_pending');
 assert.deepEqual(f.calls,['resume']);
 f.online();
 assert.equal((await f.engine().scanOne('source')).status,'recovered');
 assert.deepEqual(f.calls,['resume','test']);
});

test('a stream Hook waiting for the turn to settle cannot schedule a replacement Goal',async t=>{
 const f=fixture(t,'network');
 f.snapshot.thread.status.type='active';
 const error={message:'stream disconnected before completion'};
 f.snapshot.turns[0].error=error;
 f.deps.wait=async()=>{f.goal.goal_id='replacement';f.snapshot.thread.status.type='idle';};
 const result=await f.engine().postModelRequest({session_id:'source',turn_id:'failed',status:'failed',error});
 assert.equal(result.status,'goal_changed');
 assert.equal(listTasks(f.root).length,0);
 assert.deepEqual(f.calls,[]);
});

test('a stream failure must still belong to the same turn and Goal after acquiring the lease',async t=>{
 for(const change of ['turn','goal']){
  const f=fixture(t,'network'),error={message:'stream disconnected before completion'};
  f.snapshot.turns[0].error=error;
  f.deps.acquireSessionLease=async()=>{
   if(change==='turn')f.snapshot.turns[0].id='newer';
   else f.goal.goal_id='replacement';
   return {release:async()=>{}};
  };
  const result=await f.engine().postModelRequest({session_id:'source',turn_id:'failed',status:'failed',error});
  assert.equal(result.status,change==='turn'?'changed':'goal_changed');
  assert.equal(listTasks(f.root).length,0);
  assert.deepEqual(f.calls,[]);
 }
});

test('an immediate repeat 503 schedules another resume before IQ and doubles failures across turns',async t=>{
 const f=fixture(t);await resume(f);
 for(const [index,delay] of [300,600,900,900].entries()){
  f.advance(2);f.fail(index%2?502:503);const failed=await f.engine().scanOne('source');assert.equal(failed.status,'waiting_retry');assert.equal(Date.parse(failed.nextAttemptAt),f.now()+delay*1000);
  assert.ok(listTasks(f.root).some(task=>task.nextAttemptAt===failed.nextAttemptAt));
  f.advance(delay-1);assert.equal((await f.engine().scanOne('source')).status,'waiting_retry');f.advance(1);
  assert.equal((await f.engine().scanOne('source')).status,'connectivity_pending');assert.equal(f.calls.filter(call=>call==='test').length,0);
 }
 f.online();assert.equal((await f.engine().scanOne('source')).status,'recovered');assert.equal(f.calls.filter(call=>call==='resume').length,5);
});

test('a failed IQ with unavailable cleanup pauses the resumed Goal and retries the complete sequence',async t=>{
 const f=fixture(t),run=f.deps.goalTest;let first=true;
 f.deps.goalTest=async(...args)=>{const result=await run(...args);if(first){first=false;return {...result,passed:false,reason:'test_answer_incorrect',cleanupError:'test_conditional_delete_unavailable'};}return result;};
 await resume(f);f.online();const failed=await f.engine().scanOne('source');assert.equal(failed.status,'goal_test_failed');assert.equal(Date.parse(failed.nextAttemptAt),f.now()+300000);assert.equal(f.goal.status,'paused');assert.deepEqual(f.calls,['resume','test','pause']);
 f.advance(300);assert.equal((await f.engine().scanOne('source')).status,'connectivity_pending');assert.deepEqual(f.calls,['resume','test','pause','resume']);
 f.advance(1);f.online();assert.equal((await f.engine().scanOne('source')).status,'recovered');assert.deepEqual(f.calls,['resume','test','pause','resume','test']);
});

test('a busy model slot retains connectivity and retries IQ without another resume',async t=>{
 const f=fixture(t);await resume(f);f.online();f.deps.acquireModelTestLease=async()=>null;
 const result=await f.engine().scanOne('source');assert.equal(result.status,'deferred');assert.ok(result.nextAttemptAt);assert.deepEqual(f.calls,['resume']);
 f.advance(f.settings.uiTimeoutSeconds);f.deps.acquireModelTestLease=async()=>({release:async()=>{}});
 assert.equal((await f.engine().scanOne('source')).status,'recovered');assert.deepEqual(f.calls,['resume','test']);
});

test('an active Goal with only old failed-turn output cannot prove connectivity',async t=>{
 const f=fixture(t);f.snapshot.turns[0].items.push({id:'old',type:'agentMessage',text:'Earlier output'});await resume(f);
 assert.equal((await f.engine().scanOne('source')).status,'connectivity_pending');assert.deepEqual(f.calls,['resume']);
 f.advance(f.settings.goalTest.timeoutSeconds);const result=await f.engine().scanOne('source');assert.equal(result.status,'waiting_retry');assert.equal(result.reason,'connectivity_timeout');assert.deepEqual(f.calls,['resume','pause']);
});

test('a previously blocked legacy IQ failure can enter the new recovery flow',async t=>{
 const f=fixture(t);writeJson(path.join(f.root,'state',hash('source\nfailed')+'.json'),{id:'source',interruptionId:'failed',status:'goal_test_failed',testBlocked:true,goalTest:{passed:false,reason:'test_turn_failed'}});
 await resume(f);f.online();assert.equal((await f.engine().scanOne('source')).status,'recovered');
});

test('a manual pause or replacement Goal during connectivity observation stops automatic control',async t=>{
 for(const change of ['pause','goal','project']){
  const f=fixture(t);await resume(f);if(change==='pause')f.goal.status='paused';if(change==='goal')f.goal.goal_id='replacement';if(change==='project')f.snapshot.thread.cwd=path.join(f.root,'other');
  const result=await f.engine().scanOne('source');assert.ok(['changed','goal_changed'].includes(result.status));assert.deepEqual(f.calls,['resume']);
 }
});

test('a scan re-evaluates the same blocked failure after its old context was superseded',async t=>{
 const f=fixture(t);await f.engine().scanOne('source');f.advance(1);
 f.goal.status='active';
 assert.equal((await f.engine().scanOne('source')).status,'changed');
 const file=taskFile(f.root,'source\nfailed');assert.equal(readTask(file).phase,'superseded');
 f.goal.status='blocked';
 const before=fs.readFileSync(file),job=await f.engine().recover('source',{registerOnly:true,retryGoalTest:true});
 assert.equal(job.status,'queued');assert.deepEqual(fs.readFileSync(file),before);assert.deepEqual(f.calls,[]);
 assert.equal((await f.engine().recover('source',job.options)).status,'waiting_retry');
 f.advance(1);assert.equal((await f.engine().scanOne('source')).status,'connectivity_pending');
 f.online();assert.equal((await f.engine().scanOne('source')).status,'recovered');assert.deepEqual(f.calls,['resume','test']);
});

for(const field of ['model','reasoningEffort'])test('a verified GTAM pause survives a '+field+' change and restarts recovery with fresh IQ',async t=>{
 const f=fixture(t),run=f.deps.goalTest;let failed=true;
 f.deps.goalTest=async(...args)=>{const result=await run(...args);return failed?{...result,passed:false,reason:'test_answer_incorrect'}:result;};
 await resume(f);f.online();assert.equal((await f.engine().scanOne('source')).status,'goal_test_failed');
 f.snapshot.thread[field]='updated';
 const scheduled=await f.engine().scanOne('source');assert.equal(scheduled.status,'waiting_retry');assert.equal(Date.parse(scheduled.nextAttemptAt),f.now()+300000);
 assert.equal(readTask(taskFile(f.root,'source\nfailed')).phase,'waiting_retry');
 f.advance(300);assert.equal((await f.engine().scanOne('source')).status,'connectivity_pending');
 failed=false;f.online();assert.equal((await f.engine().scanOne('source')).status,'recovered');
 assert.deepEqual(f.calls,['resume','test','pause','resume','test']);
});

for(const field of ['model','reasoningEffort']){
 test('changing '+field+' before network resume keeps its deadline and tests current settings',async t=>{
  const f=fixture(t),run=f.deps.goalTest;await f.engine().scanOne('source');f.snapshot.thread[field]='updated';
  f.deps.goalTest=async(source,...args)=>{assert.equal(source.thread[field],'updated');return run(source,...args);};
  assert.equal((await f.engine().scanOne('source')).status,'waiting_retry');
  f.advance(1);assert.equal((await f.engine().scanOne('source')).status,'connectivity_pending');
  f.online();assert.equal((await f.engine().scanOne('source')).status,'recovered');assert.deepEqual(f.calls,['resume','test']);
 });
 test('changing '+field+' while connectivity is pending continues without resending resume',async t=>{
  const f=fixture(t),run=f.deps.goalTest;await resume(f);f.snapshot.thread[field]='updated';
  f.deps.goalTest=async(source,...args)=>{assert.equal(source.thread[field],'updated');return run(source,...args);};
  assert.equal((await f.engine().scanOne('source')).status,'connectivity_pending');
  f.online();assert.equal((await f.engine().scanOne('source')).status,'recovered');assert.deepEqual(f.calls,['resume','test']);
 });
 test('changing '+field+' during IQ discards the old result and runs a fresh current-model test',async t=>{
  const f=fixture(t),run=f.deps.goalTest;let first=true;await resume(f);f.online();
  f.deps.goalTest=async(source,...args)=>{const result=await run(source,...args);if(first){first=false;f.snapshot.thread[field]='updated';}else assert.equal(source.thread[field],'updated');return result;};
  const result=await f.engine().scanOne('source');assert.equal(result.status,'deferred');
  assert.equal(readTask(taskFile(f.root,'source\nfailed')).phase,'waiting_retry');
  assert.equal((await f.engine().scanOne('source')).status,'recovered');assert.deepEqual(f.calls,['resume','test','test']);
 });
}

test('a model change reconciles its pending old-model test before creating the new-model test',async t=>{
 const f=fixture(t),run=f.deps.goalTest;let attempt=0;await resume(f);f.online();
 f.deps.goalTest=async(source,config,options)=>{
  attempt++;assert.equal(source.thread.model,attempt<3?'model':'updated');
  if(attempt===1){const result=await run(source,config,options);f.snapshot.thread.model='updated';return {...result,passed:false,lifecycle:'timeout_unknown',reason:'test_timeout'};}
  if(attempt===2){assert.equal(options.existing.threadId,'test-1');f.calls.push('reconcile');return {passed:true,lifecycle:'completed'};}
  assert.equal(options.existing,undefined);return run(source,config,options);
 };
 assert.equal((await f.engine().scanOne('source')).status,'goal_test_running');
 f.advance(f.settings.uiTimeoutSeconds);
 assert.equal((await f.engine().scanOne('source')).status,'deferred');
 assert.equal((await f.engine().scanOne('source')).status,'recovered');assert.deepEqual(f.calls,['resume','test','reconcile','test']);
});

for(const pending of [false,true])test('a legacy changed task with a confirmed resume continues '+(pending?'its registered old-model test':'connectivity observation'),async t=>{
 const f=fixture(t),run=f.deps.goalTest;await resume(f);
 if(pending){
  f.online();f.deps.goalTest=async(...args)=>{const result=await run(...args);f.snapshot.thread.model='updated';return {...result,passed:false,lifecycle:'timeout_unknown',reason:'test_timeout'};};
  await f.engine().scanOne('source');f.deps.goalTest=async(source,settings,options)=>{
   if(options.existing){assert.equal(source.thread.model,'model');f.calls.push('reconcile');return {passed:true,lifecycle:'completed'};}
   assert.equal(source.thread.model,'updated');return run(source,settings,options);
  };
 }
 const file=path.join(f.root,'state','connectivity',hash('source')+'.json'),state=JSON.parse(fs.readFileSync(file,'utf8'));
 writeJson(file,{...state,status:'changed',reason:'exception_recovery_context_changed',nextAttemptAt:null});
 const task=taskFile(f.root,'source\nfailed');writeTask(task,{...readTask(task),phase:'superseded',lastReason:'exception_recovery_context_changed'});
 f.snapshot.thread.model='updated';
 const job=await f.engine().recover('source',{registerOnly:true,retryGoalTest:true});assert.equal(job.status,'queued');
 assert.equal((await f.engine().recover('source',job.options)).status,pending?'deferred':'connectivity_pending');
 if(!pending)f.online();
 assert.equal((await f.engine().scanOne('source')).status,'recovered');
 assert.equal(f.calls.filter(call=>call==='resume').length,1);
});

test('re-evaluation rechecks the Goal after the session lease is acquired',async t=>{
 const f=fixture(t);await f.engine().scanOne('source');f.advance(1);f.goal.status='active';
 assert.equal((await f.engine().scanOne('source')).status,'changed');f.goal.status='blocked';
 const job=await f.engine().recover('source',{registerOnly:true,retryGoalTest:true});assert.equal(job.status,'queued');
 f.deps.acquireSessionLease=async()=>{f.goal.status='paused';return {release:async()=>{}};};
 assert.equal((await f.engine().recover('source',job.options)).status,'changed');
 assert.equal(readTask(taskFile(f.root,'source\nfailed')).phase,'superseded');assert.deepEqual(f.calls,[]);
});

test('a superseded legacy exception record can enter connectivity recovery for the same stopped Goal',async t=>{
 const f=fixture(t),jobKey='source\nfailed';
 const goalBefore={goalId:'goal',objectiveHash:hash(f.goal.objective),tokenBudget:100,tokensUsed:10};
 writeJson(path.join(f.root,'state',hash(jobKey)+'.json'),{id:'source',interruptionId:'failed',status:'changed',reason:'exception_recovery_context_changed',sourceCwd:f.root,sourceModel:'older-model',sourceEffort:'high',exceptionType:'service',goalBefore});
 writeTask(taskFile(f.root,jobKey),createTask({jobKind:'exception_recovery',jobKey,sourceThreadId:'source',phase:'superseded',lastReason:'exception_recovery_context_changed',goalEvidence:goalBefore}));
 await resume(f);f.online();assert.equal((await f.engine().scanOne('source')).status,'recovered');
});

for(const change of ['replacement','complete','manual-pause','project','host','unknown-send','pending-test'])test('context re-evaluation preserves the '+change+' boundary',async t=>{
 const f=fixture(t);await f.engine().scanOne('source');f.advance(1);f.goal.status='active';
 assert.equal((await f.engine().scanOne('source')).status,'changed');f.goal.status='blocked';
 if(change==='replacement')f.goal.goal_id='replacement';
 if(change==='complete')f.goal.status='complete';
 if(change==='manual-pause')f.goal.status='paused';
 if(change==='project')f.snapshot.thread.cwd=path.join(f.root,'another-project');
 if(change==='host')f.snapshot.thread.hostId='remote';
 if(['unknown-send','pending-test'].includes(change)){
  const file=path.join(f.root,'state','connectivity',hash('source')+'.json'),state=JSON.parse(fs.readFileSync(file,'utf8'));
  writeJson(file,{...state,...(change==='unknown-send'?{resumeDelivery:'unknown'}:{goalTestRunning:{threadId:'pending-test'}})});
 }
 const result=await f.engine().scanOne('source');assert.ok(['changed','goal_changed','manual_review','no_match'].includes(result.status));
 assert.equal(readTask(taskFile(f.root,'source\nfailed')).phase,'superseded');assert.deepEqual(f.calls,[]);
});

test('an unknown resume is observed after restart and never sent twice without evidence',async t=>{
 const f=fixture(t);f.deps.resumeConnectivity=async(source,config,options)=>{f.calls.push('resume');await options.onCommandAttempt({channel:'native'});throw Object.assign(new Error('transport_lost'),{commandAttempted:true});};
 await f.engine().scanOne('source');f.advance(1);assert.equal((await f.engine().scanOne('source')).status,'resume_unconfirmed');
 f.advance(1000);assert.equal((await f.engine().scanOne('source')).status,'resume_unconfirmed');assert.deepEqual(f.calls,['resume']);
});

test('registration discovers active connectivity work and stores a future retry without sending commands',async t=>{
 const f=fixture(t);const first=await f.engine().recover('source',{registerOnly:true,retryGoalTest:true});assert.equal(first.status,'queued');assert.deepEqual(f.calls,[]);
 await resume(f);f.online();const job=await f.engine().recover('source',{registerOnly:true,retryGoalTest:true});assert.equal(job.status,'queued');assert.deepEqual(f.calls,['resume']);
 assert.equal((await f.engine().recover('source',job.options)).status,'recovered');
});

test('a completed tool from before resume is not a new model response',async t=>{
 const f=fixture(t);f.snapshot.turns[0].items.push({id:'old-tool',type:'commandExecution',status:'inProgress'});await resume(f);
 f.snapshot.turns[0].status='inProgress';delete f.snapshot.turns[0].error;
 f.snapshot.turns[0].items[0].status='completed';
 assert.equal((await f.engine().scanOne('source')).status,'connectivity_pending');assert.deepEqual(f.calls,['resume']);
});

test('an IQ transport exception pauses the original Goal and schedules another full recovery',async t=>{
 const f=fixture(t);await resume(f);f.online();f.deps.goalTest=async()=>{f.calls.push('test');throw new Error('stream disconnected before completion');};
 const result=await f.engine().scanOne('source');assert.equal(result.status,'goal_test_failed');assert.ok(result.nextAttemptAt);assert.equal(f.goal.status,'paused');assert.deepEqual(f.calls,['resume','test','pause']);
});

test('an uncompleted registered IQ keeps its request key across a full retry and scanner restart',async t=>{
 const f=fixture(t),requests=[];let first=true;
 f.deps.goalTest=async(source,settings,options)=>{
  f.calls.push('test');requests.push({requestKey:options.requestKey,existing:options.existing});
  if(first){first=false;await options.onCreated({threadId:'pending-test'});return {passed:false,reason:'test_timeout',lifecycle:'timeout_unknown',threadId:'pending-test'};}
  return {passed:true,threadId:'pending-test',lifecycle:'completed'};
 };
 await resume(f);f.online();assert.equal((await f.engine().scanOne('source')).status,'goal_test_failed');
 f.advance(300);assert.equal((await f.engine().scanOne('source')).status,'connectivity_pending');f.advance(1);f.online();
 assert.equal((await f.engine().scanOne('source')).status,'recovered');assert.equal(requests.length,2);assert.equal(requests[1].requestKey,requests[0].requestKey);assert.equal(requests[1].existing.threadId,'pending-test');
});

test('a temporarily unavailable pause retries the pause without running IQ again',async t=>{
 const f=fixture(t),pause=f.deps.pauseGoal;let available=false;
 f.deps.pauseGoal=async(...args)=>{if(!available)throw Object.assign(new Error('control_owner_unavailable'),{commandAttempted:false,safeToRetry:true});return pause(...args);};
 f.deps.goalTest=async()=>{f.calls.push('test');return {passed:false,reason:'test_no_reply'};};
 await resume(f);f.online();assert.equal((await f.engine().scanOne('source')).status,'deferred');
 f.advance(f.settings.uiTimeoutSeconds);available=true;
 const result=await f.engine().scanOne('source');assert.equal(result.status,'goal_test_failed');assert.equal(f.goal.status,'paused');assert.deepEqual(f.calls,['resume','test','pause']);
});

test('incomplete source evidence before a pause cannot control the Goal',async t=>{
 const f=fixture(t);await resume(f);f.online();
 f.deps.goalTest=async()=>{f.calls.push('test');f.snapshot.evidence={completeness:'unknown',reason:'source_connection_lost'};return {passed:false,reason:'test_no_reply'};};
 const result=await f.engine().scanOne('source');assert.equal(result.status,'evidence_pending');assert.deepEqual(f.calls,['resume','test']);assert.ok(result.nextAttemptAt);
});

test('a resolved network recovery permits the next context-limit recovery',async t=>{
 const f=fixture(t);await resume(f);f.online();assert.equal((await f.engine().scanOne('source')).status,'recovered');
 f.fail('context_length_exceeded');f.deps.wait=async()=>{};
 f.deps.compact=async()=>{f.calls.push('compact');f.snapshot.thread.status.type='idle';f.snapshot.turns.unshift({id:'compact',status:'completed',items:[{type:'contextCompaction',id:'compact-item'}]});};
 f.deps.resume=async()=>{f.calls.push('context-resume');f.goal.status='active';};
 assert.equal((await f.engine().scanOne('source')).status,'recovered');assert.deepEqual(f.calls,['resume','test','compact','test','context-resume']);
});

test('a new authentication failure during connectivity observation uses its own notify policy',async t=>{
 const f=fixture(t);f.settings.exceptionPolicies.auth.enabled=true;await resume(f);f.fail('invalid_api_key');
 const result=await f.engine().scanOne('source');assert.equal(result.status,'notified');assert.deepEqual(f.calls,['resume']);
});

test('a rapid service failure after a passed test preserves the increasing wait',async t=>{
 const f=fixture(t);await resume(f);f.online();assert.equal((await f.engine().scanOne('source')).status,'recovered');
 f.advance(2);f.fail(502);let result=await f.engine().scanOne('source');assert.equal(Date.parse(result.nextAttemptAt),f.now()+300000);
 f.advance(300);await f.engine().scanOne('source');f.advance(1);f.online();assert.equal((await f.engine().scanOne('source')).status,'recovered');
 f.advance(2);f.fail(503);result=await f.engine().scanOne('source');assert.equal(Date.parse(result.nextAttemptAt),f.now()+600000);
});
test('a confirmed resume that becomes blocked in the same turn schedules a complete retry',async t=>{
 const f=fixture(t);await resume(f);f.goal.status='blocked';f.snapshot.thread.status.type='systemError';
 const result=await f.engine().scanOne('source');assert.equal(result.status,'waiting_retry');assert.equal(result.reason,'connectivity_failed');assert.equal(Date.parse(result.nextAttemptAt),f.now()+300000);assert.deepEqual(f.calls,['resume']);
});
for(const [phase,status] of [['resolved','duplicate'],['superseded','changed'],['manual_review','manual_review']])test('connectivity honors canonical '+phase+' without sending commands',async t=>{
 const f=fixture(t);await f.engine().scanOne('source');const file=taskFile(f.root,'source\nfailed');writeTask(file,{...readTask(file),phase});f.advance(1000);
 assert.equal((await f.engine().scanOne('source')).status,status);assert.deepEqual(f.calls,[]);assert.equal(readTask(file).phase,phase);
});
test('a legacy unknown resume receipt is reconciled without sending another resume',async t=>{
 const f=fixture(t);const jobKey='source\nfailed';
 writeTask(taskFile(f.root,jobKey),createTask({jobKind:'exception_recovery',jobKey,sourceThreadId:'source',phase:'reconcile_pending',pauseReceipt:{resumeAttempted:true,resumeDelivery:'unknown'}}));
 assert.equal((await f.engine().scanOne('source')).status,'resume_unconfirmed');f.advance(1000);assert.equal((await f.engine().scanOne('source')).status,'resume_unconfirmed');assert.deepEqual(f.calls,[]);
});

test('the session lease remains held until the asynchronous resume and its state writes finish',async t=>{
 const f=fixture(t);
 assert.equal((await f.engine().scanOne('source')).status,'waiting_retry');
 f.advance(1);
 let releaseCommand,started,released=false;
 const ready=new Promise(resolve=>started=resolve),finish=new Promise(resolve=>releaseCommand=resolve);
 f.deps.acquireSessionLease=async()=>({release:async()=>{released=true;}});
 const original=f.deps.resumeConnectivity;
 f.deps.resumeConnectivity=async(...args)=>{started();await finish;assert.equal(released,false);return original(...args);};
 const pending=f.engine().scanOne('source');
 await ready;
 assert.equal(released,false);
 releaseCommand();
 assert.equal((await pending).status,'connectivity_pending');
 assert.equal(released,true);
 assert.equal(readTask(taskFile(f.root,'source\nfailed')).phase,'waiting_retry');
});
