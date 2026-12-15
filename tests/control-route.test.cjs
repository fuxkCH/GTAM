const test=require('node:test'),assert=require('node:assert/strict');
const {executeWithFallback}=require('../lib/control-route.cjs');
function fixture(){
 const source={thread:{id:'business',status:{type:'idle'},model:'same-model',reasoningEffort:'max'},turns:[{id:'interruption',status:'failed',items:[]}]};
 const goal={goal_id:'original-goal',objective:'Preserve business work',token_budget:null,tokens_used:10,time_used_seconds:2,status:'blocked'},calls=[];
 const f={source,goal,calls};
 f.deps={read:async()=>structuredClone(source),goal:async()=>structuredClone(goal),
  native:async(s,c,a,o)=>{calls.push('native:'+a);await o.onCommandAttempt?.();return {method:'native'};},
  desktop:async(s,c,a,o)=>{calls.push('desktop:'+a);await o.onCommandAttempt?.();return {method:'desktop'};},
  log:event=>calls.push(event)};
 f.run=(action='compact',options={})=>executeWithFallback(f.deps,structuredClone(source),{},action,options);
 return f;
}
const failed=(delivery,message='connection_failed',rpcCode)=>Object.assign(new Error(message),{delivery,rpcCode});
test('incomplete reconciliation never authorizes desktop fallback or claims success',async()=>{
 for(const delivery of ['not_sent','unknown']){const f=fixture();f.deps.native=async()=>{f.source.evidence={completeness:'unknown',reason:'source_items_missing'};throw failed(delivery);};await assert.rejects(f.run(),error=>error.message==='control_reconciliation_unavailable'&&error.reconciliationReason==='source_items_missing'&&error.commandAttempted===(delivery==='unknown'));assert.ok(!f.calls.includes('desktop:compact'));}
});
test('native success never invokes the desktop path and identifies the sending channel',async()=>{
 const f=fixture(),attempts=[];const result=await f.run('compact',{onCommandAttempt:info=>attempts.push(info)});
 assert.equal(result.channel,'native');assert.deepEqual(attempts,[{channel:'native'}]);assert.ok(!f.calls.includes('desktop:compact'));
});
for(const error of [failed('not_sent'),failed('response_error','Method not found',-32601)])test('a definite pre-execution failure switches to desktop once: '+error.delivery,async()=>{
 const f=fixture(),attempts=[];f.deps.native=async()=>{throw error;};
 const result=await f.run('compact',{onCommandAttempt:info=>attempts.push(info)});
 assert.equal(result.channel,'desktop');assert.equal(f.calls.filter(x=>x==='desktop:compact').length,1);assert.deepEqual(attempts,[{channel:'desktop'}]);
 assert.ok(f.calls.some(x=>x.event==='control_fallback'&&x.reason===error.message));
});
for(const delivery of ['unknown','response_error'])test('unchanged history cannot prove a sent request was not executed: '+delivery,async()=>{
 const f=fixture();f.deps.native=async()=>{throw failed(delivery);};
 await assert.rejects(f.run(),error=>error.commandAttempted===true&&error.safeToRetry===false);assert.ok(!f.calls.includes('desktop:compact'));
});
test('a lost response with an actual new Compact continues observation without a second command',async()=>{
 const f=fixture();f.deps.native=async()=>{f.source.thread.status.type='active';f.source.turns.unshift({id:'actual-compact',status:'inProgress',items:[{type:'contextCompaction'}]});throw failed('unknown');};
 const result=await f.run();assert.equal(result.channel,null);assert.equal(result.attemptedChannel,'native');assert.equal(result.reconciled,true);assert.equal(result.compactionTurnId,'actual-compact');assert.ok(!f.calls.includes('desktop:compact'));
});
test('a lost Goal response is reconciled against the original Goal without desktop input',async()=>{
 const f=fixture();f.deps.native=async()=>{f.goal.status='active';f.goal.tokens_used++;throw failed('unknown');};
 const result=await f.run('resume');assert.equal(result.reconciled,true);assert.equal(result.channel,null);assert.ok(!f.calls.includes('desktop:resume'));
});
test('manual Goal recovery during a definitely unsent native attempt is not credited to the plugin',async()=>{
 const f=fixture();f.deps.native=async()=>{f.goal.status='active';throw failed('not_sent');};
 const result=await f.run('resume');assert.equal(result.reconciled,true);assert.equal(result.channel,'external');assert.ok(!f.calls.includes('desktop:resume'));
});
test('an externally started Compact after an unsent native request is observed without another send',async()=>{
 const f=fixture();f.deps.native=async()=>{f.source.thread.status.type='active';f.source.turns.unshift({id:'external-compact',status:'inProgress',items:[{type:'contextCompaction'}]});throw failed('not_sent');};
 const result=await f.run();assert.equal(result.channel,'external');assert.equal(result.compactionTurnId,'external-compact');assert.ok(!f.calls.includes('desktop:compact'));
});
test('fallback refuses a different chat, new work, model settings or replaced Goal',async()=>{
 for(const change of ['chat','turn','model','effort','goal','budget','tokens','time']){
  const f=fixture();f.deps.native=async()=>{
   if(change==='chat')f.source.thread.id='other';if(change==='turn')f.source.turns.unshift({id:'new-work',status:'inProgress',items:[{type:'userMessage'}]});
   if(change==='model')f.source.thread.model='other';if(change==='effort')f.source.thread.reasoningEffort='low';if(change==='goal')f.goal.goal_id='replacement';
   if(change==='budget')f.goal.token_budget=100;if(change==='tokens')f.goal.tokens_used=0;if(change==='time')f.goal.time_used_seconds=0;
   throw failed('not_sent');
  };
  await assert.rejects(f.run(),error=>error.message==='control_fallback_target_changed');assert.ok(!f.calls.includes('desktop:compact'),change);
 }
});
test('an unavailable reconciliation read preserves uncertainty instead of enabling fallback',async()=>{
 const f=fixture();f.deps.native=async()=>{throw failed('unknown');};f.deps.read=async()=>{throw new Error('read_unavailable');};
 await assert.rejects(f.run(),error=>error.commandAttempted===true&&error.safeToRetry===false&&error.reconciliationReason==='read_unavailable');assert.ok(!f.calls.includes('desktop:compact'));
});
test('missing history after a lost response stays unknown without a false Compact or another send',async()=>{
 const f=fixture();f.deps.native=async()=>{f.source.turns=[];throw failed('unknown');};
 await assert.rejects(f.run(),error=>error.message==='connection_failed'&&error.commandAttempted===true&&error.safeToRetry===false);assert.ok(!f.calls.includes('desktop:compact'));
});

test('an unavailable native pause remains retryable without a desktop action',async()=>{
 const f=fixture();f.goal.status='active';f.source.thread.status.type='active';
 f.deps.native=async()=>{throw failed('not_sent','control_owner_unavailable');};
 await assert.rejects(f.run('pause'),error=>error.message==='control_owner_unavailable'&&error.commandAttempted===false&&error.safeToRetry===true);
 assert.ok(!f.calls.includes('desktop:pause'));
});
test('resume falls back once for a verified paused or blocked Goal after a definite native refusal',async()=>{
 for(const status of ['paused','blocked']){
  const f=fixture(),attempts=[];f.goal.status=status;
  f.deps.native=async()=>{throw status==='paused'?failed('not_sent','control_owner_unavailable'):failed('response_error','unsupported',-32601);};
  const result=await f.run('resume',{onCommandAttempt:info=>attempts.push(info.channel)});
  assert.equal(result.channel,'desktop');assert.deepEqual(attempts,['desktop']);
  assert.equal(f.calls.filter(value=>value==='desktop:resume').length,1);
 }
});
test('desktop resume rechecks the source and Goal after navigation and before each Invoke',async()=>{
 for(const change of ['new-turn','goal','status','active','systemError','model','evidence']){
  const f=fixture(),attempts=[];
  f.deps.native=async()=>{throw failed('not_sent','control_owner_unavailable');};
  f.deps.desktop=async(s,c,a,options)=>{
   if(change==='new-turn')f.source.turns.unshift({id:'user-turn'});
   if(change==='goal')f.goal.goal_id='other';
   if(change==='status')f.goal.status='paused';
   if(change==='active'||change==='systemError')f.source.thread.status.type=change;
   if(change==='model')f.source.thread.model='other';
   if(change==='evidence')f.source.evidence={completeness:'unknown'};
   await options.onCommandAttempt();
  };
  await assert.rejects(f.run('resume',{onCommandAttempt:info=>attempts.push(info)}),error=>error.commandAttempted===false&&error.safeToRetry===true,change);
  assert.deepEqual(attempts,[]);
 }
});
test('a missing Goal or conflicting native identity cannot authorize desktop resume',async()=>{
 for(const reason of ['control_goal_missing','control_goal_changed','control_original_goal_changed','control_goal_state_changed']){
  const f=fixture();f.deps.native=async()=>{throw failed('not_sent',reason);};
  await assert.rejects(f.run('resume'),error=>error.commandAttempted===false);
  assert.ok(!f.calls.includes('desktop:resume'));
 }
});

test('an unknown native Goal mutation never reaches Desktop fallback',async()=>{
 for(const action of ['pause','resume']){
  const f=fixture();
  if(action==='pause'){f.goal.status='active';f.source.thread.status.type='active';}
  else{f.goal.status='paused';f.source.turns[0].items=[{type:'contextCompaction'}];}
  f.deps.native=async()=>{throw failed('unknown','response_lost');};
  await assert.rejects(f.run(action),error=>error.commandAttempted===true&&error.safeToRetry===false);
  assert.ok(!f.calls.includes('desktop:'+action));
 }
});
