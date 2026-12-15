const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {Recovery,readJson,hash}=require('../lib/recovery.cjs'),{executeWithFallback}=require('../lib/control-route.cjs');
const {defaults}=require('./fixtures/recovery-config.cjs');
function fixture(t){
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'compact-route-recovery-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 const source={thread:{id:'business',model:'same-model',reasoningEffort:'max',status:{type:'idle'}},turns:[{id:'interruption',status:'failed',error:{message:defaults.triggerPatterns[0]},items:[]}]};
 const goal={goal_id:'original',objective:'Preserve the original objective',token_budget:200,tokens_used:10,time_used_seconds:2,status:'blocked'},calls=[];
 const f={source,goal,calls,saved:()=>readJson(path.join(root,'state',hash('business\ninterruption')+'.json'))};
 const execute=async(s,c,action,options,channel)=>{
  calls.push(channel+':'+action);await options.onCommandAttempt?.();
  if(action==='compact'){source.thread.status.type='active';source.turns.unshift({id:'actual-compact',status:'inProgress',items:[{type:'contextCompaction'}]});}
  else goal.status='active';
 };
 f.route={read:async()=>structuredClone(source),goal:async()=>({...goal}),log:()=>{},
  native:(s,c,a,o)=>execute(s,c,a,o,'native'),desktop:(s,c,a,o)=>execute(s,c,a,o,'desktop')};
 f.deps={...f.route,compact:(s,c,o)=>executeWithFallback(f.route,s,c,'compact',o),resume:(s,c,o)=>executeWithFallback(f.route,s,c,'resume',o),
  observeCompact:async(id,interruption,c,{onStarted})=>{assert.equal(c.compactObservationSeconds,30);const started=await onStarted({snapshot:structuredClone(source),compactionTurnId:'actual-compact'});await started.completion;return {status:'healthy',snapshot:structuredClone(source),compactionTurnId:'actual-compact'};},
  goalTest:async()=>{calls.push('test');return {passed:true};}};
 f.engine=new Recovery({...defaults,enabled:true},root,f.deps);return f;
}
test('native recovery retains observation and independent testing before resuming the unchanged Goal',async t=>{
 const f=fixture(t),before={...f.goal};assert.equal((await f.engine.scanOne('business')).status,'recovered');
 assert.deepEqual(f.calls,['native:compact','test','native:resume']);assert.deepEqual(f.goal,{...before,status:'active'});
 assert.equal(f.saved().compactChannel,'native');assert.equal(f.saved().resumeChannel,'native');assert.equal(f.saved().compactReconciled,false);
});
test('an unavailable owner falls back for Compact and resume with one test and one command each',async t=>{
 const f=fixture(t);f.route.native=async(s,c,a)=>{f.calls.push('native:'+a);throw Object.assign(new Error('control_owner_unavailable'),{delivery:'not_sent'});};
 assert.equal((await f.engine.scanOne('business')).status,'recovered');
 assert.deepEqual(f.calls,['native:compact','desktop:compact','test','native:resume','desktop:resume']);
 assert.equal(f.saved().compactChannel,'desktop');assert.equal(f.saved().resumeChannel,'desktop');
 assert.equal(f.saved().compactAttemptCount,1);assert.equal(f.goal.status,'active');
});
test('an unavailable desktop after a pass retries only resume and reuses the committed answer',async t=>{
 const f=fixture(t),native=f.route.native,desktop=f.route.desktop;
 f.route.native=async(s,c,a,o)=>{
  if(a==='compact')return native(s,c,a,o);
  throw Object.assign(new Error('control_owner_unavailable'),{delivery:'not_sent'});
 };
 f.route.desktop=async()=>{throw Object.assign(new Error('interactive_desktop_unavailable'),{safeToRetry:true,commandAttempted:false});};
 const first=await f.engine.scanOne('business');
 assert.equal(first.status,'deferred');assert.equal(first.reason,'interactive_desktop_unavailable');
 assert.equal(f.saved().resumeDelivery,'not_sent');assert.equal(f.goal.status,'blocked');
 f.route.desktop=desktop;f.source.thread.status.type='idle';f.source.turns[0].status='completed';
 assert.equal((await f.engine.scanOne('business')).status,'recovered');
 assert.deepEqual(f.calls,['native:compact','test','desktop:resume']);assert.equal(f.saved().resumeChannel,'desktop');
});
test('lost native Compact and Goal responses reconcile without any duplicate desktop actions',async t=>{
 const f=fixture(t),native=f.route.native;f.route.native=async(...args)=>{await native(...args);throw Object.assign(new Error('response_lost'),{delivery:'unknown'});};
 assert.equal((await f.engine.scanOne('business')).status,'recovered');assert.deepEqual(f.calls,['native:compact','test','native:resume']);
 assert.equal(f.saved().compactChannel,null);assert.equal(f.saved().resumeChannel,null);assert.equal(f.saved().compactReconciled,true);assert.equal(f.saved().resumeReconciled,true);
});
test('manual state changes during unsent native attempts are persisted without claiming an automatic command',async t=>{
 const f=fixture(t);f.route.native=async(s,c,action)=>{
  if(action==='compact'){f.source.thread.status.type='active';f.source.turns.unshift({id:'actual-compact',status:'inProgress',items:[{type:'contextCompaction'}]});}
  else f.goal.status='active';
  throw Object.assign(new Error('owner_control_unavailable'),{delivery:'not_sent'});
 };
 assert.equal((await f.engine.scanOne('business')).status,'recovered');assert.equal(f.saved().compactChannel,'external');assert.equal(f.saved().resumeChannel,'external');assert.equal(f.saved().commandAttempted,false);assert.equal(f.saved().compactAttemptCount,0);
});
test('unknown native execution stays protected across subsequent recovery scans',async t=>{
 const f=fixture(t);f.route.native=async()=>{f.calls.push('native:compact');throw Object.assign(new Error('response_lost'),{delivery:'unknown'});};
 assert.equal((await f.engine.scanOne('business')).status,'compact_unconfirmed');assert.equal((await f.engine.scanOne('business')).requiresReview,true);
 assert.deepEqual(f.calls,['native:compact']);assert.equal(f.goal.status,'blocked');assert.equal(f.saved().compactAttemptCount,1);assert.equal(f.saved().status,'compact_unconfirmed');
});
test('native Compact success cannot bypass an incorrect independent answer',async t=>{
 const f=fixture(t);f.deps.goalTest=async()=>{f.calls.push('test');return {passed:false,reason:'test_answer_incorrect'};};
 assert.equal((await f.engine.scanOne('business')).status,'goal_test_failed');assert.deepEqual(f.calls,['native:compact','test']);assert.equal(f.goal.status,'blocked');
});
test('a failed preparation on the next verified attempt cannot retain the previous execution channel',async t=>{
 const f=fixture(t);f.deps.observeCompact=async(id,source,c,{onStarted})=>{
  await onStarted({snapshot:structuredClone(f.source),compactionTurnId:'actual-compact'});
  f.source.thread.status.type='idle';f.source.turns[0].status='failed';f.source.turns[0].error={message:'Error running remote compact task: temporary failure'};
  return {status:'compact_failed'};
 };
 assert.equal((await f.engine.scanOne('business')).status,'compact_failed');assert.equal(f.saved().compactChannel,'native');
 f.route.native=async()=>{throw Object.assign(new Error('owner_control_unavailable'),{delivery:'not_sent'});};
 f.route.desktop=async()=>{throw Object.assign(new Error('draft_present'),{commandAttempted:false,safeToRetry:true});};
 assert.equal((await f.engine.scanOne('business')).status,'deferred');assert.equal(f.saved().commandAttempted,false);assert.equal(f.saved().compactChannel,null);assert.equal(f.saved().compactAttemptedChannel,null);
});
test('Recovery passes its original Goal identity through both command routes',async t=>{
 const f=fixture(t),original={...f.goal},native=f.route.native;f.route.native=async(s,c,action,options)=>{assert.deepEqual(options.expectedGoal,original);return native(s,c,action,options);};assert.equal((await f.engine.scanOne('business')).status,'recovered');
});
test('a replacement Goal just before routing is not adopted for Compact or resume',async t=>{
 for(const action of ['compact','resume']){
  const f=fixture(t),previous=f.deps[action];f.deps[action]=(snapshot,settings,options)=>{f.goal.goal_id='replacement';return previous(snapshot,settings,options);};const result=await f.engine.scanOne('business');assert.notEqual(result.status,'recovered');assert.ok(!f.calls.includes('native:'+action));assert.ok(!f.calls.includes('desktop:'+action));assert.equal(f.goal.status,'blocked');
 }
});

test('a compact recovery case allows the initial send plus only three retries',async t=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'compact-retry-limit-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 const source={thread:{id:'business',model:'same-model',reasoningEffort:'max',status:{type:'idle'}},turns:[{id:'interruption',status:'failed',error:{message:defaults.triggerPatterns[0]},items:[]}]};
 const goal={goal_id:'original',objective:'Preserve the original objective',token_budget:200,tokens_used:10,time_used_seconds:2,status:'blocked'};
 let attempts=0;
 const deps={read:async()=>structuredClone(source),goal:async()=>({...goal}),log:()=>{},compact:async(_snapshot,_settings,{onCommandAttempt})=>{
  attempts++;await onCommandAttempt({channel:'fixture'});
  const id='failed-compact-'+attempts;source.thread.status.type='idle';source.turns.unshift({id,status:'failed',error:{message:'Error running remote compact task: temporary failure'},items:[]});
  return {commandAttempted:true,channel:'fixture'};
 },observeCompact:async(_id,_source,_settings,{onStarted})=>{await onStarted({compactionTurnId:source.turns[0].id,compactStartedAt:'2026-12-09T00:00:00.000Z'});return {status:'compact_failed',reason:'compact_failed'};}};
 let engine=new Recovery({...defaults,enabled:true,resumeGoalAfterCompact:false},root,deps);
 assert.equal((await engine.scanOne('business')).status,'compact_failed');
 assert.equal((await engine.scanOne('business')).status,'compact_failed');
 engine=new Recovery({...defaults,enabled:true,resumeGoalAfterCompact:false},root,deps);
 assert.equal((await engine.scanOne('business')).status,'compact_failed');
 assert.equal((await engine.scanOne('business')).status,'compact_failed');
 assert.equal(attempts,4);
 const fifth=await engine.scanOne('business');
 assert.equal(fifth.status,'compact_failed');
 assert.equal(fifth.reason,'compact_retry_exhausted');
 assert.equal(attempts,4);
 const saved=readJson(path.join(root,'state',hash('business\ninterruption')+'.json'));
 assert.equal(saved.compactAttemptCount,4);
 assert.equal(saved.compactRetryExhausted,true);
});
