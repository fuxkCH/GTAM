const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const {GoalInspector}=require('../lib/goal-inspection.cjs');

function fixture(t,{goalStatus='active',answers=[false],pause=true,resume=true,validate}={}){
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'gtam-goal-inspection-'));
 t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 let goal={goal_id:'goal-1',objective:'keep working',status:goalStatus,token_budget:100,tokens_used:4,time_used_seconds:2};
 let snapshot={thread:{id:'source',cwd:root,hostId:'local',model:'model-a',reasoningEffort:'max',status:{type:'active'}},turns:[{id:'turn-1',status:'inProgress',items:[]}]};
 const calls=[];
 const inspector=new GoalInspector({root,config:()=>({enabled:true,goalInspection:{enabled:true},goalTest:{question:'q',expectedAnswer:'21'}}),listIds:async()=>['source'],read:async()=>structuredClone(snapshot),goal:async()=>structuredClone(goal),goalTest:async()=>{const passed=answers.shift()??false;calls.push('test');return {passed,validity:'valid',outcome:passed?'pass':'fail',reason:passed?undefined:'test_answer_incorrect',lifecycle:'completed',threadId:'test-'+calls.filter(v=>v==='test').length};},validateGoalTestResult:validate,pauseGoal:pause?async(_snapshot,_settings,options)=>{calls.push('pause');await options.onCommandAttempt?.({channel:'fixture'});goal.status='paused';return {confirmed:true,goalId:goal.goal_id,channel:'fixture'};}:undefined,resumeGoal:resume?async(_snapshot,_settings,options)=>{calls.push('resume');await options.onCommandAttempt?.({channel:'fixture'});goal.status='active';return {confirmed:true,goalId:goal.goal_id,channel:'fixture'};}:undefined,report:state=>calls.push('report:'+state.status),log:()=>{}});
 return {root,goal,snapshot,calls,inspector};
}

test('valid wrong answer pauses an active Goal and records GTAM ownership',async t=>{
 const f=fixture(t,{answers:[false]});
 const result=await f.inspector.scan();
 assert.equal(result[0].status,'paused_owned');
 assert.deepEqual(f.calls,['test','pause','report:paused_owned']);
 assert.equal(f.goal.status,'paused');
 const state=JSON.parse(fs.readFileSync(path.join(f.root,'inspection','source.json'),'utf8'));
 assert.equal(state.pauseReceipt.goalId,'goal-1');
});

test('invalid test result leaves an active Goal running without pause',async t=>{
 const f=fixture(t);
 f.inspector.goalTest=async()=>{f.calls.push('test');return {passed:false,validity:'invalid',outcome:'invalid',reason:'test_transcript_invalid',lifecycle:'completed'};};
 const result=await f.inspector.scan();
 assert.equal(result[0].status,'inspection_invalid');
 assert.deepEqual(f.calls,['test','report:inspection_invalid']);
 assert.equal(f.goal.status,'active');
});

test('an uncommitted valid-looking result leaves an active Goal running without pause',async t=>{
 const f=fixture(t,{answers:[false],validate:()=>false});
 const result=await f.inspector.scan();
 assert.equal(result[0].status,'inspection_invalid');
 assert.equal(result[0].reason,'test_result_not_committed');
 assert.deepEqual(f.calls,['test','report:inspection_invalid']);
 assert.equal(f.goal.status,'active');
});

test('an idle source session with an active Goal is not inspected',async t=>{
 const f=fixture(t,{answers:[false]});
 f.snapshot.thread.status.type='idle';
 const result=await f.inspector.scan();
 assert.deepEqual(result,[]);
 assert.deepEqual(f.calls,[]);
});

test('an unconfirmed desktop resume cannot be repeated by the next inspection',async t=>{
 const f=fixture(t,{answers:[false,true,true]});
 assert.equal((await f.inspector.scan())[0].status,'paused_owned');
 let attempts=0;
 f.inspector.resumeGoal=async(s,c,options)=>{
  await options.onCommandAttempt({channel:'desktop'});attempts++;
  throw Object.assign(new Error('desktop_process_timeout'),{safeToRetry:false});
 };
 assert.equal((await f.inspector.scan())[0].status,'resume_unconfirmed');
 assert.equal((await f.inspector.scan())[0].status,'resume_unconfirmed');
 assert.equal(attempts,1);
});
test('the next inspection retests a GTAM paused Goal and resumes after a pass',async t=>{
 const f=fixture(t,{answers:[false,true]});
 assert.equal((await f.inspector.scan())[0].status,'paused_owned');
 const second=await f.inspector.scan();
 assert.equal(second[0].status,'recovered');
 assert.deepEqual(f.calls,['test','pause','report:paused_owned','test','resume','report:recovered']);
 assert.equal(f.goal.status,'active');
});

test('a second wrong answer keeps the same GTAM pause ownership for a later scan',async t=>{
 const f=fixture(t,{answers:[false,false,true]});
 assert.equal((await f.inspector.scan())[0].status,'paused_owned');
 assert.equal((await f.inspector.scan())[0].status,'inspection_failed');
 assert.equal(f.goal.status,'paused');
 assert.equal((await f.inspector.scan())[0].status,'recovered');
 assert.deepEqual(f.calls,['test','pause','report:paused_owned','test','report:inspection_failed','test','resume','report:recovered']);
});

test('a manually paused Goal is not inspected or resumed',async t=>{
 const f=fixture(t,{goalStatus:'paused',answers:[true]});
 const result=await f.inspector.scan();
 assert.equal(result[0].status,'manual_review');
 assert.deepEqual(f.calls,['report:manual_review']);
});

test('a changed source after testing invalidates the result before pause',async t=>{
 const f=fixture(t,{answers:[false]});
 const original=f.inspector.goalTest;
 f.inspector.goalTest=async(...args)=>{const result=await original(...args);f.snapshot.turns.unshift({id:'new-user-work',status:'completed',items:[{type:'userMessage'}]});return result;};
 const result=await f.inspector.scan();
 assert.equal(result[0].status,'changed');
 assert.deepEqual(f.calls,['test','report:changed']);
 assert.equal(f.goal.status,'active');
});

test('missing Goal control capability preserves a retryable deferred state',async t=>{
 const f=fixture(t,{answers:[false],pause:false});
 const result=await f.inspector.scan();
 assert.equal(result[0].status,'deferred');
 assert.equal(result[0].reason,'native_goal_control_unavailable');
 assert.deepEqual(f.calls,['report:deferred']);
 assert.equal(f.goal.status,'active');
});

test('a GTAM paused Goal with unavailable resume capability remains paused',async t=>{
 const f=fixture(t,{answers:[false,true],resume:false});
 assert.equal((await f.inspector.scan())[0].status,'paused_owned');
 const result=await f.inspector.scan();
 assert.equal(result[0].status,'deferred');
 assert.equal(result[0].reason,'native_goal_control_unavailable');
 assert.equal(f.goal.status,'paused');
});

test('one inspection test is shared by a model group and uses the lowest known effort',async t=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'gtam-goal-group-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 const goals=new Map(['low','high','other'].map(id=>[id,{goal_id:'goal-'+id,objective:'keep working',status:'active',token_budget:100,tokens_used:4,time_used_seconds:2}]));
 const snapshots=new Map([
  ['low',{thread:{id:'low',cwd:root,hostId:'local',model:'model-a',reasoningEffort:'low',status:{type:'active'}},turns:[{id:'turn-low',status:'inProgress',items:[]}]}],
  ['high',{thread:{id:'high',cwd:root,hostId:'local',model:'model-a',reasoningEffort:'max',status:{type:'active'}},turns:[{id:'turn-high',status:'inProgress',items:[]}]}],
  ['other',{thread:{id:'other',cwd:root,hostId:'local',model:'model-b',reasoningEffort:'medium',status:{type:'active'}},turns:[{id:'turn-other',status:'inProgress',items:[]}]}]
 ]);
 const calls=[];
 const inspector=new GoalInspector({root,config:()=>({enabled:true,goalInspection:{enabled:true},goalTest:{question:'q',expectedAnswer:'21'}}),listIds:async()=>['high','low','other'],read:async id=>structuredClone(snapshots.get(id)),goal:async id=>structuredClone(goals.get(id)),goalTest:async snapshot=>{calls.push('test:'+snapshot.thread.id);return {passed:false,validity:'valid',outcome:'fail',reason:'test_answer_incorrect',lifecycle:'completed',threadId:'test-'+snapshot.thread.id};},validateGoalTestResult:()=>{calls.push('validate');return true;},pauseGoal:async(snapshot,_settings,options)=>{calls.push('pause:'+snapshot.thread.id);await options.onCommandAttempt?.({channel:'fixture'});goals.get(snapshot.thread.id).status='paused';return {confirmed:true,goalId:goals.get(snapshot.thread.id).goal_id,channel:'fixture'};},report:()=>{},log:()=>{}});
 const result=await inspector.scan();
 assert.deepEqual(calls,['test:low','validate','pause:low','pause:high','test:other','validate','pause:other']);
 assert.equal(result.filter(row=>row.status==='paused_owned').length,3);
 const highState=JSON.parse(fs.readFileSync(path.join(root,'inspection','high.json'),'utf8'));
 assert.equal(highState.inspectionGroup.representativeId,'low');
 assert.equal(highState.inspectionGroup.representativeEffort,'low');
});

test('a GTAM pause survives an invalid inspection result and can resume after the next valid pass',async t=>{
 const f=fixture(t,{answers:[false,true]});assert.equal((await f.inspector.scan())[0].status,'paused_owned');
 const original=f.inspector.goalTest;f.inspector.goalTest=async()=>({passed:false,validity:'invalid',outcome:'invalid',reason:'test_transcript_invalid',lifecycle:'completed'});
 assert.equal((await f.inspector.scan())[0].status,'inspection_invalid');assert.equal(f.goal.status,'paused');
 f.inspector.goalTest=original;assert.equal((await f.inspector.scan())[0].status,'recovered');assert.equal(f.goal.status,'active');
});

test('a GTAM pause survives a busy inspection lease and resumes when the lease becomes available',async t=>{
 const f=fixture(t,{answers:[false,true]});assert.equal((await f.inspector.scan())[0].status,'paused_owned');
 f.inspector.acquireSessionLease=async()=>null;assert.equal((await f.inspector.scan())[0].reason,'inspection_busy');assert.equal(f.goal.status,'paused');
 f.inspector.acquireSessionLease=async()=>({release:async()=>{}});assert.equal((await f.inspector.scan())[0].status,'recovered');assert.equal(f.goal.status,'active');
 assert.equal(f.calls.filter(call=>call==='test').length,2);
});

test('a representative that changes before testing can be replaced once without duplicating the model test',async t=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'gtam-goal-group-representative-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 const ids=['low','high','other'];
 const goals=new Map(ids.map(id=>[id,{goal_id:'goal-'+id,objective:'keep working',status:'active',token_budget:100,tokens_used:4,time_used_seconds:2}]));
 const snapshots=new Map([
  ['low',{thread:{id:'low',cwd:root,hostId:'local',model:'model-a',reasoningEffort:'low',status:{type:'active'}},turns:[{id:'turn-low',status:'inProgress',items:[]}]}],
  ['high',{thread:{id:'high',cwd:root,hostId:'local',model:'model-a',reasoningEffort:'max',status:{type:'active'}},turns:[{id:'turn-high',status:'inProgress',items:[]}]}],
  ['other',{thread:{id:'other',cwd:root,hostId:'local',model:'model-a',reasoningEffort:'max',status:{type:'active'}},turns:[{id:'turn-other',status:'inProgress',items:[]}]}]
 ]);
 const calls=[],reads=new Map();
 const inspector=new GoalInspector({root,config:()=>({enabled:true,goalInspection:{enabled:true},goalTest:{question:'q',expectedAnswer:'21'}}),listIds:async()=>ids,read:async id=>{const count=(reads.get(id)||0)+1;reads.set(id,count);const value=structuredClone(snapshots.get(id));if(id==='low'&&count>1)value.thread.id='stale-low';return value;},goal:async id=>structuredClone(goals.get(id)),goalTest:async snapshot=>{calls.push('test:'+snapshot.thread.id);return {passed:false,validity:'valid',outcome:'fail',reason:'test_answer_incorrect',lifecycle:'completed'};},validateGoalTestResult:()=>true,pauseGoal:async(snapshot,_settings,options)=>{calls.push('pause:'+snapshot.thread.id);await options.onCommandAttempt?.({channel:'fixture'});goals.get(snapshot.thread.id).status='paused';return {confirmed:true,goalId:goals.get(snapshot.thread.id).goal_id,channel:'fixture'};},report:()=>{},log:()=>{}});
 const result=await inspector.scan();
 assert.deepEqual(calls,['test:high','pause:high','pause:other']);
 assert.equal(result.find(row=>row.id==='low').status,'changed');
 assert.equal(result.filter(row=>row.status==='paused_owned').length,2);
});

test('an invalid representative test blocks the remaining model group for this scan',async t=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'gtam-goal-group-invalid-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 const goals=new Map(['low','high'].map(id=>[id,{goal_id:'goal-'+id,objective:'keep working',status:'active',token_budget:100,tokens_used:4,time_used_seconds:2}]));
 const snapshots=new Map(['low','high'].map((id,index)=>[id,{thread:{id,cwd:root,hostId:'local',model:'model-a',reasoningEffort:index?'max':'low',status:{type:'active'}},turns:[{id:'turn-'+id,status:'inProgress',items:[]}]}]));
 const calls=[];
 const inspector=new GoalInspector({root,config:()=>({enabled:true,goalInspection:{enabled:true},goalTest:{question:'q',expectedAnswer:'21'}}),listIds:async()=>['low','high'],read:async id=>structuredClone(snapshots.get(id)),goal:async id=>structuredClone(goals.get(id)),goalTest:async snapshot=>{calls.push('test:'+snapshot.thread.id);return {passed:false,validity:'invalid',outcome:'invalid',reason:'test_transcript_invalid',lifecycle:'completed'};},pauseGoal:async()=>{calls.push('pause');},report:()=>{},log:()=>{}});
 const result=await inspector.scan();
 assert.deepEqual(calls,['test:low']);
 assert.equal(result.find(row=>row.id==='low').status,'inspection_invalid');
 assert.equal(result.find(row=>row.id==='high').status,'deferred');
 assert.equal(result.find(row=>row.id==='high').reason,'inspection_group_unavailable');
});

test('a representative that changes after testing does not trigger a second model test',async t=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'gtam-goal-group-after-change-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 const goals=new Map(['low','high'].map(id=>[id,{goal_id:'goal-'+id,objective:'keep working',status:'active',token_budget:100,tokens_used:4,time_used_seconds:2}]));
 const snapshots=new Map(['low','high'].map((id,index)=>[id,{thread:{id,cwd:root,hostId:'local',model:'model-a',reasoningEffort:index?'max':'low',status:{type:'active'}},turns:[{id:'turn-'+id,status:'inProgress',items:[]}]}]));
 const calls=[];
 const inspector=new GoalInspector({root,config:()=>({enabled:true,goalInspection:{enabled:true},goalTest:{question:'q',expectedAnswer:'21'}}),listIds:async()=>['low','high'],read:async id=>structuredClone(snapshots.get(id)),goal:async id=>structuredClone(goals.get(id)),goalTest:async snapshot=>{calls.push('test:'+snapshot.thread.id);snapshots.get('low').turns.unshift({id:'new-work',status:'completed',items:[{type:'userMessage'}]});return {passed:false,validity:'valid',outcome:'fail',reason:'test_answer_incorrect',lifecycle:'completed'};},validateGoalTestResult:()=>true,pauseGoal:async()=>{calls.push('pause');},report:()=>{},log:()=>{}});
 const result=await inspector.scan();
 assert.deepEqual(calls,['test:low']);
 assert.equal(result.find(row=>row.id==='low').status,'changed');
 assert.equal(result.find(row=>row.id==='high').reason,'inspection_group_unavailable');
});

test('a target changed after grouping is left untouched while other targets are checked',async t=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'gtam-goal-group-target-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 const ids=['low','changed','other'];
 const goals=new Map(ids.map(id=>[id,{goal_id:'goal-'+id,objective:'keep working',status:'active',token_budget:100,tokens_used:4,time_used_seconds:2}]));
 const snapshots=new Map(ids.map((id,index)=>[id,{thread:{id,cwd:root,hostId:'local',model:'model-a',reasoningEffort:index?'max':'low',status:{type:'active'}},turns:[{id:'turn-'+id,status:'inProgress',items:[]}]}]));
 const calls=[];
 const inspector=new GoalInspector({root,config:()=>({enabled:true,goalInspection:{enabled:true},goalTest:{question:'q',expectedAnswer:'21'}}),listIds:async()=>ids,read:async id=>structuredClone(snapshots.get(id)),goal:async id=>structuredClone(goals.get(id)),goalTest:async snapshot=>{calls.push('test:'+snapshot.thread.id);return {passed:false,validity:'valid',outcome:'fail',reason:'test_answer_incorrect',lifecycle:'completed'};},validateGoalTestResult:()=>true,pauseGoal:async(snapshot,_settings,options)=>{calls.push('pause:'+snapshot.thread.id);await options.onCommandAttempt?.({channel:'fixture'});goals.get(snapshot.thread.id).status='paused';if(snapshot.thread.id==='low')snapshots.get('changed').turns.unshift({id:'new-work',status:'completed',items:[{type:'userMessage'}]});return {confirmed:true,goalId:goals.get(snapshot.thread.id).goal_id,channel:'fixture'};},report:()=>{},log:()=>{}});
 const result=await inspector.scan();
 assert.deepEqual(calls,['test:low','pause:low','pause:other']);
 assert.equal(result.find(row=>row.id==='changed').status,'changed');
 assert.equal(result.find(row=>row.id==='other').status,'paused_owned');
});

test('an unknown reasoning effort is deferred without becoming a group representative',async t=>{
 const f=fixture(t,{answers:[false]});
 f.snapshot.thread.reasoningEffort='experimental';
 const result=await f.inspector.scan();
 assert.equal(result[0].status,'deferred');
 assert.equal(result[0].reason,'reasoning_effort_unknown');
 assert.deepEqual(f.calls,['report:deferred']);
});
