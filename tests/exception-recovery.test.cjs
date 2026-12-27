const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),os=require('node:os');
const {Recovery,classify,hookStatus}=require('../lib/recovery.cjs'),{normaliseConfig}=require('../lib/config.cjs');
function fixture(t,policies={}){
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'gtam-exception-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 const settings=normaliseConfig({configSchemaVersion:2,enabled:true,stopHookEnabled:true,postModelRequestHookEnabled:true,triggerPatterns:['TEST_CONTEXT_LIMIT'],exceptionPolicies:policies}),snapshot={thread:{id:'source',title:'Exception source',cwd:root,hostId:'local',model:'same-model',reasoningEffort:'max',status:{type:'idle'}},turns:[{id:'failure',status:'failed',error:{code:'invalid_api_key',message:'Credential rejected'},items:[]}]},goal={goal_id:'original',objective:'Preserve objective',status:'blocked',token_budget:100,tokens_used:10},calls=[],reports=[];
 const deps={read:async()=>structuredClone(snapshot),goal:async()=>structuredClone(goal),config:()=>settings,log:()=>{},report:state=>reports.push(structuredClone(state)),wait:async()=>{},acquireSessionLease:async()=>({release:async()=>{}}),commandScopedDesktopLock:true,compact:async()=>calls.push('compact'),goalTest:async()=>{calls.push('test');return {passed:true};},resume:async()=>calls.push('resume')};
 return {root,settings,snapshot,goal,calls,reports,deps,engine:new Recovery(settings,root,deps)};
}
test('the real classifier selects structured auth before a weaker context text match',t=>{
 const f=fixture(t,{auth:{enabled:true}});f.snapshot.turns[0].error.message=f.settings.triggerPatterns[0];const candidate=classify(f.snapshot,f.goal,f.settings);assert.equal(candidate?.exception.type,'auth');assert.equal(candidate.exception.action,'notify');assert.equal(candidate.exception.matchedBy,'code');
});
test('serialized request errors match their structured code with empty text rules',t=>{
 const f=fixture(t,{context:{triggerPatterns:[]}}),details={error:{code:'session_turn_limit_exceeded',message:'Model turn limit reached'}};
 for(const error of [JSON.stringify(details),{message:JSON.stringify(details)},details]){
  f.snapshot.turns[0].error=error;
  const candidate=classify(f.snapshot,f.goal,f.settings);assert.equal(candidate?.exception.type,'context');assert.equal(candidate.exception.matchedBy,'code');
  assert.equal(hookStatus({hook_event_name:'PostModelRequest',session_id:'source',turn_id:'failure',status:'failed',error},f.settings),'matched');
 }
 f.snapshot.turns[0].error={code:'invalid_api_key',message:JSON.stringify(details)};assert.equal(classify(f.snapshot,f.goal,f.settings)?.exception.type,'auth');
});
test('all four event categories use the effective policy and one bounded text classification',t=>{
 const f=fixture(t,{auth:{enabled:true},network:{enabled:true,triggerPatterns:['network disconnected']},service:{enabled:true,triggerPatterns:['service unavailable']}});
 for(const [error,type,action] of [[{message:f.settings.triggerPatterns[0]},'context','compact_iq'],[{code:'ECONNRESET',message:'network disconnected'},'network','backoff_iq'],[{httpStatus:503,message:'service unavailable'},'service','fixed_iq'],[{httpStatus:403,code:'permission_denied'},'auth','notify']]){f.snapshot.turns[0].error=error;const candidate=classify(f.snapshot,f.goal,f.settings);assert.equal(candidate?.exception.type,type);assert.equal(candidate.exception.action,action);}
});
test('disabled stronger policy and a failed matcher cannot fall through to context recovery',async t=>{
 const f=fixture(t);f.snapshot.turns[0].error.message=f.settings.triggerPatterns[0];assert.equal((await f.engine.scanOne('source')).status,'no_match');assert.deepEqual(f.calls,[]);
 f.settings.exceptionPolicies.auth.matchMode='regex';f.settings.exceptionPolicies.auth.triggerPatterns=['['];f.snapshot.turns[0].error={message:f.settings.triggerPatterns[0]};const result=await f.engine.scanOne('source');assert.equal(result.status,'evidence_pending');assert.equal(result.reason,'regex_invalid');assert.deepEqual(f.calls,[]);
});
test('notify is durably deduplicated across Hook, scan and executor restart without any model or command',async t=>{
 const f=fixture(t,{auth:{enabled:true}}),event={hook_event_name:'PostModelRequest',session_id:'source',turn_id:'failure',status:'failed',error:f.snapshot.turns[0].error};
 assert.equal(hookStatus(event,f.settings),'matched');assert.equal((await f.engine.postModelRequest(event)).status,'notified');assert.deepEqual(f.calls,[]);assert.equal(f.reports.length,1);assert.equal(f.reports[0].goalBefore.goalId,'original');assert.equal(f.reports[0].exceptionType,'auth');assert.equal(f.goal.status,'blocked');
 assert.equal((await f.engine.scanOne('source')).status,'duplicate');assert.equal((await new Recovery(f.settings,f.root,f.deps).postModelRequest(event)).status,'duplicate');assert.equal(f.reports.length,1);assert.deepEqual(f.calls,[]);
});
test('context notify obeys its action and a changed effective policy may notify once again',async t=>{
 const f=fixture(t,{context:{action:'notify'}});f.snapshot.turns[0].error={message:f.settings.triggerPatterns[0]};assert.equal((await f.engine.scanOne('source')).status,'notified');assert.deepEqual(f.calls,[]);
 f.settings.exceptionPolicies.context.caseSensitive=true;assert.equal((await f.engine.scanOne('source')).status,'notified');assert.equal(f.reports.length,2);assert.equal((await f.engine.scanOne('source')).status,'duplicate');
});
test('Hook names, disabled categories and nonfailed requests never reach policy actions',async t=>{
 const f=fixture(t,{auth:{enabled:true}}),event={hook_event_name:'PostModelRequest',session_id:'source',turn_id:'failure',status:'failed',error:{code:'invalid_api_key'}};
 for(const change of [{hook_event_name:'Stop'},{status:'completed'},{session_id:''},{turn_id:''}])assert.equal((await f.engine.postModelRequest({...event,...change})).status,'no_match');assert.deepEqual(f.calls,[]);assert.equal(f.reports.length,0);
});
function retryFixture(t,type='network',maxAttempts){
 const f=fixture(t,{[type]:{enabled:true,...(maxAttempts?{retry:{maxAttempts}}:{})}});let now=Date.parse('2026-12-07T02:00:00Z'),attempts=0;f.deps.now=()=>now;f.advance=seconds=>now+=seconds*1000;f.now=()=>now;f.answers=[true];f.options=[];f.snapshot.turns[0].error=type==='network'?{code:'ECONNRESET',message:'Connection lost'}:{httpStatus:503,message:'Service unavailable'};
 f.deps.goalTest=async(snapshot,settings,options)=>{attempts++;f.calls.push('test');await options.onCreated({threadId:'test-'+attempts});const passed=f.answers.shift()??false;return {threadId:'test-'+attempts,passed,reason:passed?undefined:'test_answer_incorrect',lifecycle:'completed'};};
 f.deps.resumeException=async(snapshot,settings,options)=>{f.calls.push('conditional-resume');f.options.push(options);await options.onCommandAttempt?.({channel:'conditional-fixture'});f.goal.status='active';return {confirmed:true,goalId:f.goal.goal_id,channel:'conditional-fixture'};};return f;
}
test('network waits 30 seconds, preserves the deadline across Hook and restart, then tests and resumes without Compact',async t=>{
 const f=retryFixture(t),first=await f.engine.scanOne('source');assert.equal(first.status,'waiting_retry');assert.equal(Date.parse(first.nextAttemptAt),f.now()+30000);assert.deepEqual(f.calls,[]);
 f.advance(29);assert.equal((await new Recovery(f.settings,f.root,f.deps).scanOne('source')).status,'waiting_retry');assert.deepEqual(f.calls,[]);f.advance(1);assert.equal((await f.engine.scanOne('source')).status,'recovered');assert.deepEqual(f.calls,['test','conditional-resume']);assert.equal(f.options[0].proof.kind,'exception');assert.equal(f.options[0].proof.interruptionId,'failure');assert.equal(f.goal.goal_id,'original');assert.equal(f.goal.tokens_used,10);
});
test('network failures use exponential intervals capped at one hour without immediate repeated tests',async t=>{
 const f=retryFixture(t);f.answers=[false,false,false,false,true];let result=await f.engine.scanOne('source');
 for(const [index,delay] of [30,60,120,240,480].entries()){assert.equal(Date.parse(result.nextAttemptAt),f.now()+delay*1000);f.advance(delay-1);assert.equal((await f.engine.scanOne('source')).status,'waiting_retry');assert.equal(f.calls.filter(x=>x==='test').length,index);f.advance(1);result=await f.engine.scanOne('source');}
 assert.equal(result.status,'recovered');assert.equal(f.calls.filter(x=>x==='test').length,5);assert.equal(f.calls.filter(x=>x==='conditional-resume').length,1);assert.ok(!f.calls.includes('compact'));
});
test('service first waits one second, then preserves the configured retry delay across Hooks and restart',async t=>{
 const f=retryFixture(t,'service');
 f.settings.exceptionPolicies.service.retry.intervalSeconds=17;
 f.answers=[false,true];
 const hook={hook_event_name:'PostModelRequest',session_id:'source',turn_id:'failure',status:'failed',error:f.snapshot.turns[0].error};
 const first=await f.engine.postModelRequest(hook);
 assert.equal(first.status,'waiting_retry');
 assert.equal(Date.parse(first.nextAttemptAt),f.now()+1000);
 assert.deepEqual(f.calls,[]);
 f.advance(1);
 const failed=await new Recovery(f.settings,f.root,f.deps).scanOne('source');
 assert.equal(failed.status,'goal_test_failed');
 assert.equal(Date.parse(failed.nextAttemptAt),f.now()+17000);
 assert.deepEqual(f.calls,['test']);
 const restarted=new Recovery(f.settings,f.root,f.deps);
 f.advance(16);
 assert.equal((await restarted.postModelRequest(hook)).status,'waiting_retry');
 assert.equal((await restarted.scanOne('source')).status,'waiting_retry');
 assert.deepEqual(f.calls,['test']);
 f.advance(1);
 assert.equal((await restarted.scanOne('source')).status,'recovered');
 assert.deepEqual(f.calls,['test','test','conditional-resume']);
 assert.equal(Date.parse(f.options[0].proof.dueAt),f.now());
});
test('a late service failure Hook cannot test a turn that has since succeeded',async t=>{
 const f=retryFixture(t,'service');
 const hook={hook_event_name:'PostModelRequest',session_id:'source',turn_id:'failure',status:'failed',error:f.snapshot.turns[0].error};
 await f.engine.postModelRequest(hook);
 f.advance(1);
 f.snapshot.turns[0].status='completed';
 f.snapshot.turns[0].error=null;
 await f.engine.postModelRequest(hook);
 await f.engine.scanOne('source');
 assert.deepEqual(f.calls,[]);
});
test('service no replies back off across rounds and restarts without resuming on failure',async t=>{
 const f=retryFixture(t,'service');
 const testGoal=f.deps.goalTest;
 let failures=4;
 f.deps.goalTest=async(...args)=>{
  const result=await testGoal(...args);
  if(failures-- > 0)return {...result,passed:false,reason:'test_no_reply',cleanupError:'test_no_reply'};
  return {...result,passed:true,reason:undefined};
 };
 let result=await f.engine.scanOne('source');
 for(const [index,delay] of [1,300,600,900,900].entries()){
  assert.equal(Date.parse(result.nextAttemptAt),f.now()+delay*1000);
  f.advance(delay-0.001);
  const restarted=new Recovery(f.settings,f.root,f.deps);
  assert.equal((await restarted.scanOne('source')).nextAttemptAt,result.nextAttemptAt);
  assert.equal(f.calls.length,index);
  assert.equal(f.goal.status,'blocked');
  f.advance(0.001);
  result=await restarted.scanOne('source');
  if(index<4)assert.equal(result.status,'goal_test_failed');
 }
 assert.equal(result.status,'recovered');
 assert.deepEqual(f.calls,['test','test','test','test','test','conditional-resume']);
 assert.equal(f.reports.at(-1).roundIndex,1);
 assert.equal(f.reports.at(-1).policyAttemptIndex,2);
});

test('a fast relapse and a missing answer share the same service backoff across turn IDs',async t=>{
 const f=retryFixture(t,'service');
 f.settings.exceptionPolicies.service.retry.intervalSeconds=17;
 f.answers=[true,true,true,true,true];
 const testGoal=f.deps.goalTest;
 f.deps.goalTest=async(...args)=>{
  const result=await testGoal(...args);
  if(result.threadId==='test-2')return {...result,passed:false,reason:'test_no_reply'};
  return result;
 };
 for(const [index,delay] of [1,17,34,68,136].entries()){
  const engine=new Recovery(f.settings,f.root,f.deps);
  if(index!==2){
   f.goal.status='blocked';
   f.snapshot.turns[0].id='failed-'+index;
   f.advance(2);
  }
  const hook={hook_event_name:'PostModelRequest',session_id:'source',turn_id:f.snapshot.turns[0].id,status:'failed',error:f.snapshot.turns[0].error};
  const first=await engine.postModelRequest(hook);
  assert.equal(Date.parse(first.nextAttemptAt),f.now()+delay*1000);
  f.advance(delay-1);
  assert.equal((await engine.postModelRequest(hook)).nextAttemptAt,first.nextAttemptAt);
  assert.equal((await engine.scanOne('source')).nextAttemptAt,first.nextAttemptAt);
  f.advance(1);
  const result=await engine.scanOne('source');
  assert.equal(result.status,index===1?'goal_test_failed':'recovered');
 }
 assert.deepEqual(f.options.map(item=>item.proof.test.threadId),['test-1','test-3','test-4','test-5']);
});

test('a delayed scan credits elapsed time since a rapid 503 and preserves the failure count',async t=>{
 const f=retryFixture(t,'service');
 f.settings.exceptionPolicies.service.retry.intervalSeconds=180;
 f.answers=[true,true,true];
 await f.engine.scanOne('source');f.advance(1);
 assert.equal((await f.engine.scanOne('source')).status,'recovered');
 for(const [index,delay] of [180,360].entries()){
  f.goal.status='blocked';
  f.advance(2);
  const failedAt=f.now();
  f.snapshot.turns[0].id='relapse-'+index;
  f.snapshot.turns[0].completedAt=failedAt/1000;
  f.advance(298);
  const engine=new Recovery(f.settings,f.root,f.deps);
  const result=await engine.scanOne('source');
  assert.equal(result.serviceFailures,index+1);
  assert.equal(Date.parse(result.nextAttemptAt),failedAt+delay*1000);
  if(index===1){
   assert.equal((await engine.scanOne('source')).status,'waiting_retry');
   f.advance(62);
  }
  assert.equal((await engine.scanOne('source')).status,'recovered');
 }
 assert.deepEqual(f.calls,['test','conditional-resume','test','conditional-resume','test','conditional-resume']);
});

test('a fast 503 before the resume receipt still waits the base interval and never resends the first command',async t=>{
 const f=retryFixture(t,'service');
 f.deps.resumeException=async(snapshot,settings,options)=>{
  await options.onCommandAttempt({channel:'native'});
  f.calls.push('resume');
  f.snapshot.turns[0].id='fast-503';
  throw Object.assign(Error('control_goal_receipt_unconfirmed'),{commandAttempted:true});
 };
 await f.engine.scanOne('source');f.advance(1);
 assert.equal((await f.engine.scanOne('source')).status,'resume_unconfirmed');
 const next=await new Recovery(f.settings,f.root,f.deps).scanOne('source');
 assert.equal(Date.parse(next.nextAttemptAt),f.now()+300000);
 f.advance(299);
 assert.equal((await f.engine.scanOne('source')).nextAttemptAt,next.nextAttemptAt);
 assert.deepEqual(f.calls,['test','resume']);
});

test('stable service or a replacement Goal starts a new one-second wait',async t=>{
 for(const change of ['stable','goal']){
  const f=retryFixture(t,'service');
  await f.engine.scanOne('source');f.advance(1);
  assert.equal((await f.engine.scanOne('source')).status,'recovered');
  f.goal.status='blocked';f.snapshot.turns[0].id='later';
  if(change==='stable')f.advance(300);
  else f.goal.goal_id='replacement';
  const result=await f.engine.scanOne('source');
  assert.equal(Date.parse(result.nextAttemptAt),f.now()+1000,change);
 }
});

test('a service timeout fails the attempt and waits for a fresh test without overlapping the old one',async t=>{
 const f=retryFixture(t,'service'),keys=[];
 const testGoal=f.deps.goalTest;
 f.answers=[true,true];
 f.deps.goalTest=async(snapshot,settings,options)=>{
  assert.ok(options.existing==null);
  keys.push(options.requestKey);
  const result=await testGoal(snapshot,settings,options);
  if(keys.length===1)return {...result,passed:false,reason:'test_timeout',lifecycle:'timeout_unknown',cleanupError:'test_timeout'};
  return result;
 };
 await f.engine.scanOne('source');f.advance(1);
 const failed=await f.engine.scanOne('source');
 assert.equal(failed.status,'goal_test_failed');
 assert.equal(Date.parse(failed.nextAttemptAt),f.now()+300000);
 assert.equal(f.goal.status,'blocked');
 f.advance(300);
 f.deps.acquireModelTestLease=async()=>{throw Error('model_test_pending');};
 const pending=await f.engine.scanOne('source');
 assert.equal(pending.status,'deferred');
 assert.equal(Date.parse(pending.nextAttemptAt),f.now()+300000);
 assert.deepEqual(f.calls,['test']);
 delete f.deps.acquireModelTestLease;f.advance(300);
 assert.equal((await f.engine.scanOne('source')).status,'recovered');
 assert.notEqual(keys[0],keys[1]);
 assert.deepEqual(f.calls,['test','test','conditional-resume']);
});

test('unverified service test evidence still parks recovery for review',async t=>{
 for(const reason of ['test_chat_not_owned','test_transcript_mismatch','test_used_tools','test_answer_format_invalid','test_record_failed']){
  const f=retryFixture(t,'service');
  f.deps.goalTest=async()=>({passed:false,reason,lifecycle:'completed'});
  await f.engine.scanOne('source');f.advance(1);
  const failed=await f.engine.scanOne('source');
  assert.equal(failed.nextAttemptAt,null,reason);
  assert.equal((await f.engine.scanOne('source')).status,'manual_review');
  assert.equal(f.goal.status,'blocked');
 }
});

test('service wrong answers use the configured interval and an exhausted round waits for a later scan to start a new round',async t=>{
 const f=retryFixture(t,'service',2);f.answers=[false,false,true];
 const first=await f.engine.scanOne('source');
 assert.equal(Date.parse(first.nextAttemptAt),f.now()+1000);
 f.advance(1);
 let result=await f.engine.scanOne('source');
 assert.equal(result.status,'goal_test_failed');assert.deepEqual(f.calls,['test']);
 assert.equal(Date.parse(result.nextAttemptAt),f.now()+300000);
 f.advance(300);result=await f.engine.scanOne('source');
 assert.equal(result.status,'goal_test_failed');assert.equal(result.roundExhausted,true);assert.equal(result.nextAttemptAt,null);
 const event={hook_event_name:'PostModelRequest',session_id:'source',turn_id:'failure',status:'failed',error:f.snapshot.turns[0].error};assert.equal((await f.engine.postModelRequest(event)).status,'waiting_scan');assert.equal(f.calls.filter(x=>x==='test').length,2);result=await f.engine.scanOne('source');assert.equal(result.status,'waiting_retry');assert.equal(result.roundIndex,1);f.advance(300);assert.equal((await f.engine.scanOne('source')).status,'recovered');assert.equal(f.calls.filter(x=>x==='test').length,3);
});
test('an unverified conditional Goal executor never falls back to the ordinary resume or spends a model test',async t=>{
 const f=retryFixture(t);delete f.deps.resumeException;await f.engine.scanOne('source');f.advance(30);const result=await f.engine.scanOne('source');assert.equal(result.status,'deferred');assert.equal(result.reason,'conditional_goal_control_unverified');assert.deepEqual(f.calls,[]);
});
test('a busy model slot neither consumes a network attempt nor moves its due time',async t=>{
 const f=retryFixture(t);await f.engine.scanOne('source');f.advance(30);f.deps.acquireModelTestLease=async()=>null;const result=await f.engine.scanOne('source');assert.equal(result.status,'deferred');assert.equal(result.reason,'model_test_busy');assert.deepEqual(f.calls,[]);delete f.deps.acquireModelTestLease;assert.equal((await f.engine.scanOne('source')).status,'recovered');assert.equal(f.calls.filter(x=>x==='test').length,1);
});
test('changing the waiting policy reschedules once from the current time while unrelated policies do not reset it',async t=>{
 const f=retryFixture(t);let result=await f.engine.scanOne('source');f.advance(10);f.settings.exceptionPolicies.auth.enabled=true;assert.equal((await f.engine.scanOne('source')).nextAttemptAt,result.nextAttemptAt);f.settings.exceptionPolicies.network.retry.initialSeconds=50;result=await f.engine.scanOne('source');assert.equal(Date.parse(result.nextAttemptAt),f.now()+50000);f.advance(49);assert.equal((await f.engine.scanOne('source')).status,'waiting_retry');assert.deepEqual(f.calls,[]);f.advance(1);assert.equal((await f.engine.scanOne('source')).status,'recovered');
});
test('an unknown conditional send is never retried, while a definitely unsent retry requires a fresh IQ result',async t=>{
 for(const delivery of ['unknown','not_sent']){const f=retryFixture(t);f.answers=[true,true];let sends=0;const send=f.deps.resumeException;f.deps.resumeException=async(snapshot,settings,options)=>{sends++;if(sends===1){await options.onCommandAttempt({channel:'conditional-fixture'});throw Object.assign(new Error('transport_lost'),delivery==='not_sent'?{safeToRetry:true,commandAttempted:false}:{commandAttempted:true});}return send(snapshot,settings,options);};await f.engine.scanOne('source');f.advance(30);const result=await f.engine.scanOne('source');assert.equal(result.status,delivery==='unknown'?'resume_unconfirmed':'deferred');if(delivery==='unknown'){f.advance(3600);assert.equal((await f.engine.scanOne('source')).status,'resume_unconfirmed');assert.equal(sends,1);assert.equal(f.calls.filter(x=>x==='test').length,1);}else{assert.equal(Date.parse(result.nextAttemptAt),f.now()+60000);f.advance(60);assert.equal((await f.engine.scanOne('source')).status,'recovered');assert.equal(sends,2);assert.equal(f.calls.filter(x=>x==='test').length,2);}}
});
test('source, Goal, model, settings and manual pause changes during IQ prevent conditional recovery',async t=>{
 for(const change of ['turn','goal','model','settings','pause','active']){const f=retryFixture(t),testGoal=f.deps.goalTest;f.deps.goalTest=async(...args)=>{const result=await testGoal(...args);if(change==='turn')f.snapshot.turns.unshift({id:'user-work',status:'completed',items:[{type:'userMessage'}]});if(change==='goal')f.goal.goal_id='replacement';if(change==='model')f.snapshot.thread.model='other';if(change==='settings')f.settings.goalTest.expectedAnswer='42';if(change==='pause')f.goal.status='paused';if(change==='active')f.snapshot.thread.status.type='active';return result;};await f.engine.scanOne('source');f.advance(30);const result=await f.engine.scanOne('source');assert.ok((change==='settings'?['deferred']:['changed','goal_changed']).includes(result.status),change+': '+result.status);assert.ok(!f.calls.includes('conditional-resume'));assert.ok(!f.calls.includes('compact'));}
});
test('a timed out network IQ test continues its registered object and consumes only one policy attempt',async t=>{
 const f=retryFixture(t);let calls=0;const keys=[];f.deps.goalTest=async(snapshot,settings,options)=>{calls++;keys.push(options.requestKey);if(calls===1){await options.onCreated({threadId:'same-test'});return {passed:false,lifecycle:'timeout_unknown',threadId:'same-test',reason:'test_timeout'};}assert.equal(options.existing.threadId,'same-test');return {passed:true,lifecycle:'completed',threadId:'same-test'};};await f.engine.scanOne('source');f.advance(30);assert.equal((await f.engine.scanOne('source')).status,'goal_test_pending');assert.equal((await new Recovery(f.settings,f.root,f.deps).scanOne('source')).status,'recovered');assert.equal(keys[0],keys[1]);assert.equal(f.reports.findLast(row=>row.status==='recovered').policyAttemptIndex,1);
});
test('a settings change during IQ parks the task so a later scan can really retry with the current settings',async t=>{
 const f=retryFixture(t);f.answers=[true,true];const model=f.deps.goalTest;let changed=false;f.deps.goalTest=async(...args)=>{const result=await model(...args);if(!changed){changed=true;f.settings.enabled=false;}return result;};await f.engine.scanOne('source');f.advance(30);const stopped=await f.engine.scanOne('source');assert.equal(stopped.status,'deferred');assert.equal(stopped.reason,'exception_settings_changed');assert.ok(!f.calls.includes('conditional-resume'));f.settings.enabled=true;assert.equal((await new Recovery(f.settings,f.root,f.deps).scanOne('source')).status,'recovered');assert.equal(f.calls.filter(x=>x==='test').length,2);
});
test('model, project or submitted user work changes while waiting invalidate the old exception before another test',async t=>{
 for(const change of ['model','project','user']){const f=retryFixture(t);await f.engine.scanOne('source');f.advance(30);if(change==='model')f.snapshot.thread.model='other-model';if(change==='project')f.snapshot.thread.cwd=path.join(f.root,'different-project');if(change==='user')f.snapshot.turns[0].items.push({id:'added-user-work',type:'userMessage',text:'New instruction'});const result=await f.engine.scanOne('source');assert.equal(result.status,'changed',change);assert.deepEqual(f.calls,[]);}
});
test('a manual pause after acquiring the session lease prevents spending another IQ test',async t=>{
 const f=retryFixture(t);await f.engine.scanOne('source');f.advance(30);f.deps.acquireSessionLease=async()=>{f.goal.status='paused';return {release:async()=>{}};};const result=await f.engine.scanOne('source');assert.equal(result.status,'goal_changed');assert.deepEqual(f.calls,[]);
});
test('project, host and same-turn user work changes during IQ revoke the old source proof',async t=>{
 for(const change of ['project','host','user']){const f=retryFixture(t),run=f.deps.goalTest;f.deps.goalTest=async(...args)=>{const result=await run(...args);if(change==='project')f.snapshot.thread.cwd=path.join(f.root,'other');if(change==='host')f.snapshot.thread.hostId='remote';if(change==='user')f.snapshot.turns[0].items.push({id:'new-work',type:'userMessage',text:'User took over'});return result;};await f.engine.scanOne('source');f.advance(30);assert.equal((await f.engine.scanOne('source')).status,'changed',change);assert.deepEqual(f.calls,['test']);}
});
test('a wrong network answer publishes its committed next deadline once in both notification and project record',async t=>{
 const {recordProjectFailure}=require('../lib/project-failure-record.cjs'),{publishStatus}=require('../lib/recovery-status.cjs'),f=retryFixture(t),notifications=[];f.answers=[false];f.deps.report=state=>{recordProjectFailure(state,f.snapshot.thread);publishStatus(state,path.join(f.root,'status'),{notify:event=>notifications.push(event)});};await f.engine.scanOne('source');f.advance(30);const result=await f.engine.scanOne('source');assert.equal(result.status,'goal_test_failed');assert.equal(notifications.length,1);assert.match(notifications[0].message,/10:01:30（北京时间）重新智商测试/u);const record=fs.readFileSync(path.join(f.root,'Goal恢复失败记录.md'),'utf8');assert.match(record,/10:01:30（北京时间）重新智商测试/u);assert.equal((record.match(/^## /gmu)||[]).length,1);
});

test('service 503 accepts structured and HTTP error formats only from failed requests',t=>{
 const f=retryFixture(t,'service');
 for(const error of [{httpStatus:503},{httpStatusCode:'503'},{statusCode:503},{error:{status_code:503}},{error:{message:'HTTP 503'}},{message:'{"error":{"message":"unexpected status 503"}}'},{status:503},{http_status:503},'HTTP 503','503 Service Unavailable','unexpected status 503','503']){
  const hook={session_id:'source',turn_id:'failure',status:'failed',hook_event_name:'PostModelRequest',error};
  assert.equal(hookStatus(hook,f.settings),'matched',JSON.stringify(error));
  assert.equal(hookStatus({...hook,status:'retrying'},f.settings),'no_match');
  f.snapshot.turns[0].error=error;
  assert.equal(classify(f.snapshot,f.goal,f.settings).exception.type,'service');
 }
 for(const message of ['ticket 503','HTTP 5031','results: 503']){
  f.snapshot.turns[0].error={message};
  assert.equal(classify(f.snapshot,f.goal,f.settings),null);
 }
 f.snapshot.turns[0].error=null;f.snapshot.turns[0].items=[{type:'agentMessage',text:'HTTP 503'}];
 assert.equal(classify(f.snapshot,f.goal,f.settings),null);
});

test('stream disconnection and common HTTP failures are recognized from the request error with empty rules',t=>{
 const f=fixture(t,{network:{enabled:true},service:{enabled:true}});
 for(const [error,type] of [
  ['stream disconnected before completion','network'],
  [{message:'Stream disconnected before completion: error sending request for url (https://example.invalid/responses)'},'network'],
  [{error:{message:'stream disconnected before completion'}},'network'],
  [{message:'connection reset by peer'},'network'],
  [{httpStatus:408},'network'],
  ['HTTP 502','service'],['502 Bad Gateway','service'],['HTTP 429 Too Many Requests','service'],['504 Gateway Timeout','service']
 ]){
  f.snapshot.turns[0].error=error;
  assert.equal(classify(f.snapshot,f.goal,f.settings)?.exception.type,type,JSON.stringify(error));
  assert.equal(hookStatus({hook_event_name:'PostModelRequest',session_id:'source',turn_id:'failure',status:'failed',error},f.settings),'matched');
 }
 f.snapshot.turns[0].error=null;f.snapshot.turns[0].items=[{type:'agentMessage',text:'stream disconnected before completion'}];
 assert.equal(classify(f.snapshot,f.goal,f.settings),null);
});

test('one network text rule covers short stream failures and Stop replies while explicit HTTP status keeps priority',t=>{
 const f=fixture(t,{network:{enabled:true,triggerPatterns:['stream disconnected']},service:{enabled:true}});
 const text='stream disconnected';
 const request={session_id:'source',turn_id:'failure',hook_event_name:'PostModelRequest',status:'failed',error:text};
 assert.equal(hookStatus(request,f.settings),'matched');
 assert.equal(hookStatus({session_id:'source',hook_event_name:'Stop',last_assistant_message:text},f.settings),'matched');
 f.snapshot.turns[0].error={message:text};
 assert.equal(classify(f.snapshot,f.goal,f.settings).exception.type,'network');
 f.snapshot.turns[0].error={message:text+' before completion',httpStatus:503};
 assert.equal(classify(f.snapshot,f.goal,f.settings).exception.type,'service');
});

test('ambiguous 401 and 403 retry as network failures while explicit authentication and quota failures remain distinct',t=>{
 const f=fixture(t,{auth:{enabled:true},network:{enabled:true},service:{enabled:true}});
 for(const error of [{httpStatus:401},{httpStatus:403},'HTTP 401 Unauthorized','403 Forbidden']){
  f.snapshot.turns[0].error=error;assert.equal(classify(f.snapshot,f.goal,f.settings)?.exception.type,'network',JSON.stringify(error));
 }
 for(const error of [
  {httpStatus:401,code:'invalid_api_key'},
  {httpStatus:403,code:'permission_denied'},
  {httpStatus:429,code:'insufficient_quota'},
  {httpStatus:403,message:'Your account does not have access to this model'},
  'HTTP 401: Invalid API key provided',
  'HTTP 403: insufficient quota',
  {httpStatus:403,error:{message:'余额不足'}}
 ]){
  f.snapshot.turns[0].error=error;const event=classify(f.snapshot,f.goal,f.settings)?.exception;
  assert.equal(event?.type,'auth',JSON.stringify(error));assert.equal(event.action,'notify');
 }
 f.snapshot.turns[0].error={httpStatus:429,message:'Too many requests'};
 assert.equal(classify(f.snapshot,f.goal,f.settings)?.exception.type,'service');
});

test('explicit auth failures notify without tests or retries even with the old saved action',async t=>{
 const f=fixture(t,{auth:{enabled:true,action:'iq_resume'}});
 assert.equal(f.settings.exceptionPolicies.auth.action,'notify');
 assert.equal((await f.engine.scanOne('source')).status,'notified');
 assert.equal((await f.engine.scanOne('source')).status,'duplicate');assert.deepEqual(f.calls,[]);
});
