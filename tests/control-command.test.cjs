const test=require('node:test'),assert=require('node:assert/strict');
const {command,probeGoalControl}=require('../lib/control-command.cjs');
function fixture(action='compact'){
 const snapshot={thread:{id:'target',model:'same-model',reasoningEffort:'max',status:{type:'idle'}},turns:[{id:'failed-turn',status:'failed',items:[]}]},goal={goal_id:'original-goal',objective:'Original work',status:'blocked',token_budget:null,tokens_used:10,time_used_seconds:2};
 const owner={directory:'private',socketPath:'private/server.sock',executable:'native.exe',serverPid:100,gatewayPid:99,nonce:'original-nonce'},calls=[];
 const state={snapshot:structuredClone(snapshot),goal:structuredClone(goal),owner:structuredClone(owner),loaded:true,nativeGoal:{threadId:'target',objective:goal.objective,status:goal.status,tokenBudget:null,tokensUsed:10,timeUsedSeconds:2}};
 if(action==='pause'){goal.status='active';snapshot.thread.status.type='active';}
 if(action==='resume')goal.status='paused';
 state.goal=structuredClone(goal);state.nativeGoal.status=goal.status;state.snapshot=structuredClone(snapshot);
 let attempts=0,closed=0;
 const client={request:async(method,params,options)=>{
  calls.push({method,params});
  if(method==='thread/loaded/list')return {data:state.loaded?['target']:[],nextCursor:null};
  if(method==='thread/goal/get')return {goal:state.nativeGoal};
  await options.beforeSend();attempts++;
  if(method==='thread/goal/set'){state.goal.status=params.status;state.nativeGoal.status=params.status;return {goal:structuredClone(state.nativeGoal)};}
  return {};
 },close:async()=>{closed++;}};
 const deps={read:async()=>structuredClone(state.snapshot),goal:async()=>structuredClone(state.goal)},settings={uiTimeoutSeconds:15};
 const io={find:async()=>structuredClone(state.owner),connect:async()=>client};
 const options={expectedGoal:goal,onCommandAttempt:async()=>calls.push({boundary:true})};
 return {snapshot,goal,owner,calls,state,client,deps,settings,io,options,run:action=>command(deps,'isolated-home',snapshot,settings,action,options,io),counts:()=>({attempts,closed})};
}
test('a still visible observed Compact resumes natively without navigating to the chat',async()=>{
 const f=fixture('resume');
 f.snapshot.thread.status.type='active';
 f.snapshot.turns=[{id:'compact-turn',status:'inProgress',items:[{type:'contextCompaction'}]}];
 f.state.snapshot=structuredClone(f.snapshot);
 assert.equal((await f.run('resume')).confirmed,true);
 const changed=fixture('resume');
 changed.state.snapshot.thread.status.type='active';
 changed.state.snapshot.turns[0].items=[{type:'userMessage'}];
 await assert.rejects(changed.run('resume'),/control_target_changed/);
});
test('pause and resume address the current Goal by threadId through the verified owner',async()=>{
 for(const action of ['pause','resume']){
  const f=fixture(action),result=await f.run(action);
  const status=action==='pause'?'paused':'active';
  assert.deepEqual(f.calls.find(call=>call.method==='thread/goal/set').params,{threadId:'target',status,origin:'automatic'});
  assert.equal(result.confirmed,true);assert.equal(result.goalId,'original-goal');assert.equal(result.threadId,'target');assert.equal(result.scope,'thread');
  assert.equal(f.state.goal.status,status);assert.deepEqual(f.counts(),{attempts:1,closed:1});
  assert.equal(f.calls.at(-1).boundary,true);
 }
});
test('incomplete source evidence prevents the actual native send boundary',async()=>{
 const f=fixture();f.state.snapshot.evidence={completeness:'unknown',reason:'source_read_timeout'};await assert.rejects(f.run('compact'),error=>error.message==='source_evidence_incomplete'&&error.delivery==='not_sent');assert.equal(f.counts().attempts,0);assert.ok(!f.calls.some(call=>call.boundary));
});
test('native Compact uses the exact loaded thread and durable send boundary without desktop input',async()=>{
 const f=fixture(),result=await f.run('compact');assert.equal(result.commandAttempted,true);assert.equal(f.counts().attempts,1);assert.equal(f.counts().closed,1);assert.deepEqual(f.calls.find(call=>call.method==='thread/compact/start').params,{threadId:'target'});assert.equal(f.calls.at(-1).boundary,true);
});
test('an unavailable owner is definitely unsent and cannot open an unrelated service',async()=>{
 const f=fixture();f.io.find=async()=>{throw new Error('control_owner_unavailable');};await assert.rejects(f.run('compact'),error=>error.delivery==='not_sent');assert.equal(f.counts().attempts,0);assert.equal(f.counts().closed,0);
});
test('disk history alone cannot authorize a native mutation on an unloaded thread',async()=>{
 const f=fixture();f.state.loaded=false;await assert.rejects(f.run('compact'),error=>error.delivery==='not_sent'&&error.message==='control_target_not_loaded');assert.equal(f.counts().attempts,0);assert.equal(f.counts().closed,1);
});
test('owner replacement during preflight cannot send Compact',async()=>{
 const f=fixture();let reads=0;f.io.find=async()=>({...f.owner,nonce:++reads===1?f.owner.nonce:'changed'});await assert.rejects(f.run('compact'),error=>error.delivery==='not_sent'&&error.message==='control_owner_changed');assert.equal(f.counts().attempts,0);
});
test('new user work, model changes and Goal replacement are rejected immediately before sending',async()=>{
 for(const change of [f=>f.state.snapshot.turns[0].id='new-work',f=>f.state.snapshot.thread.model='different',f=>f.state.snapshot.thread.reasoningEffort='low',f=>f.state.snapshot.thread.id='other',f=>f.state.goal.goal_id='replacement',f=>f.state.goal.tokens_used=0]){
  const f=fixture();change(f);await assert.rejects(f.run('compact'),error=>error.delivery==='not_sent'&&error.message==='control_target_changed');assert.equal(f.counts().attempts,0);
 }
});
test('native Goal state must agree with the original local Goal before any mutation',async()=>{
 for(const change of [f=>f.state.nativeGoal.threadId='other',f=>f.state.nativeGoal.objective='other',f=>f.state.nativeGoal.tokenBudget=100,f=>f.state.nativeGoal.tokensUsed=0,f=>f.state.nativeGoal.timeUsedSeconds=0,f=>f.state.nativeGoal=null]){
  const f=fixture();change(f);await assert.rejects(f.run('compact'),error=>error.delivery==='not_sent'&&error.message==='control_goal_changed');assert.equal(f.counts().attempts,0);
 }
});
test('preflight query failure is unsent, while a lost mutation response stays unknown',async()=>{
 const f=fixture();f.client.request=async method=>{throw Object.assign(new Error('query_lost'),{delivery:'unknown'});};await assert.rejects(f.run('compact'),error=>error.delivery==='not_sent');
 const g=fixture(),request=g.client.request;g.client.request=async(method,params,options)=>{if(method==='thread/compact/start'){await options.beforeSend();throw Object.assign(new Error('response_lost'),{delivery:'unknown'});}return request(method,params,options);};await assert.rejects(g.run('compact'),error=>error.delivery==='unknown');assert.equal(g.calls.filter(call=>call.boundary).length,1);
});
test('failed durable persistence and unconfirmed proxy close cannot claim native success',async()=>{
 const f=fixture();f.options.onCommandAttempt=async()=>{throw new Error('disk_full');};await assert.rejects(f.run('compact'),error=>error.delivery==='not_sent');assert.equal(f.counts().attempts,0);
 const g=fixture();g.client.close=async()=>{throw new Error('proxy_exit_unconfirmed');};await assert.rejects(g.run('compact'),error=>error.delivery==='unknown');assert.equal(g.counts().attempts,1);
});
test('optional null Goal and budget fields follow the installed native schema',async()=>{
 const f=fixture();delete f.state.nativeGoal.tokenBudget;await f.run('compact');assert.equal(f.counts().attempts,1);
 const g=fixture();g.options.expectedGoal=null;g.state.goal=null;g.state.nativeGoal=undefined;await g.run('compact');assert.equal(g.counts().attempts,1);
});
test('loaded thread pagination is traversed without loading a disk-only chat',async()=>{
 const f=fixture(),request=f.client.request;let pages=0;f.client.request=async(method,params,options)=>{
  if(method!=='thread/loaded/list')return request(method,params,options);pages++;if(pages===1)return {data:['other'],nextCursor:'next'};assert.equal(params.cursor,'next');return {data:['target'],nextCursor:null};
 };await f.run('compact');assert.equal(pages,2);assert.equal(f.counts().attempts,1);
});
test('a malformed Compact acknowledgement remains unknown after the durable boundary',async()=>{
 for(const reply of [null,[]]){
  const f=fixture(),request=f.client.request;
  f.client.request=async(method,params,options)=>{if(method==='thread/compact/start'){await options.beforeSend();return reply;}return request(method,params,options);};
  await assert.rejects(f.run('compact'),error=>error.delivery==='unknown'&&error.message==='control_mutation_reply_invalid');
  assert.equal(f.calls.filter(call=>call.boundary).length,1);
 }
});

test('a chat without a Goal cannot be paused, resumed or given a new Goal by control',async()=>{
 for(const action of ['pause','resume']){
  const f=fixture(action);f.options.expectedGoal=null;f.state.goal=null;f.state.nativeGoal=null;
  await assert.rejects(f.run(action),error=>error.message==='control_goal_missing'&&error.delivery==='not_sent');
  assert.equal(f.calls.some(call=>call.method==='thread/goal/set'),false);assert.equal(f.counts().attempts,0);
 }
});
test('Goal control rejects a missing native Goal and an unloaded chat before sending',async()=>{
 for(const action of ['pause','resume']){
  for(const missing of ['goal','loaded']){
   const f=fixture(action);if(missing==='goal')f.state.nativeGoal=null;else f.state.loaded=false;
   await assert.rejects(f.run(action),error=>error.delivery==='not_sent');assert.equal(f.counts().attempts,0);
  }
 }
});
test('Goal control probes the owner and loaded Goal without a mutation or durable send',async()=>{
 for(const action of ['pause','resume']){
  const f=fixture(action);
  assert.equal(await probeGoalControl(f.deps,'isolated-home',f.snapshot,f.settings,action,f.options,f.io),true);
  assert.equal(f.calls.some(call=>call.method==='thread/goal/set'||call.boundary),false);
  assert.deepEqual(f.counts(),{attempts:0,closed:1});
  f.state.loaded=false;
  assert.equal(await probeGoalControl(f.deps,'isolated-home',f.snapshot,f.settings,action,f.options,f.io),false);
  f.options.expectedGoal=null;f.state.goal=null;f.state.nativeGoal=null;
  assert.equal(await probeGoalControl(f.deps,'isolated-home',f.snapshot,f.settings,action,f.options,f.io),false);
 }
});
test('malformed, mismatched or unobserved Goal acknowledgements remain unknown after sending',async()=>{
 for(const action of ['pause','resume']){
  for(const change of ['missing','thread','status','local']){
   const f=fixture(action),request=f.client.request;
   f.client.request=async(method,params,options)=>{
    const reply=await request(method,params,options);
    if(method==='thread/goal/set'){
     if(change==='missing')delete reply.goal;
     if(change==='thread')reply.goal.threadId='other';
     if(change==='status')reply.goal.status='blocked';
     if(change==='local')f.state.goal.status='blocked';
    }
    return reply;
   };
   await assert.rejects(f.run(action),error=>error.delivery==='unknown');assert.equal(f.counts().attempts,1);
  }
 }
});
test('a completed or limited Goal is not restarted as a side effect of thread control',async()=>{
 for(const action of ['pause','resume']){
  for(const status of ['complete','budget_limited','usage_limited']){
   const f=fixture(action);f.goal.status=status;f.state.goal.status=status;f.state.nativeGoal.status=status;
   await assert.rejects(f.run(action),error=>error.message==='control_goal_state_changed'&&error.delivery==='not_sent');
   assert.equal(f.counts().attempts,0);
  }
 }
});
