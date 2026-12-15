const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {config}=require('../lib/config.cjs'),{readSettings}=require('../lib/settings.cjs');
const {defaults,hookStatus,Recovery}=require('../lib/recovery.cjs'),{defaultTest}=require('../lib/goal-test.cjs');

function fixture(t,raw){
 const root=fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()),'gtam-source-defaults-')),file=path.join(root,'config.json');
 if(raw)fs.writeFileSync(file,JSON.stringify(raw)+'\n');
 t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 return {root,file};
}

test('a fresh distribution scans with the IQ question and no event listeners or trigger text',t=>{
 const {file}=fixture(t),settings=config(file),packet=readSettings(file);
 assert.equal(settings.enabled,true);assert.equal(settings.scanEnabled,true);assert.equal(settings.scanIntervalSeconds,300);
 assert.equal(settings.composerRetryAttempts,5);
 assert.equal(settings.stopHookEnabled,false);assert.equal(settings.postModelRequestHookEnabled,false);
 assert.deepEqual(settings.triggerPatterns,[]);
 for(const policy of Object.values(settings.exceptionPolicies))assert.deepEqual(policy.triggerPatterns,[]);
 assert.equal(settings.resumeGoalAfterCompact,true);assert.deepEqual(settings.goalTest,defaultTest);assert.equal(settings.goalTest.expectedAnswer,'21');
 assert.equal(settings.goalInspection.enabled,true);assert.equal(settings.goalInspection.scanMultiplier,2);
 assert.deepEqual(settings.exceptionPolicies.network.retry,{initialSeconds:30,maxSeconds:3600,maxAttempts:50});
 assert.equal(packet.values.scanEnabled,true);assert.equal(packet.values.stopHookEnabled,false);assert.equal(packet.values.postModelRequestHookEnabled,false);
 assert.equal(packet.values.goalTestQuestion,defaultTest.question);assert.deepEqual(JSON.parse(packet.values.triggerPatternsJson),[]);
 assert.equal(packet.values.goalInspectionEnabled,true);assert.equal(packet.values.composerRetryAttempts,5);
 assert.equal(fs.existsSync(file),false);
});

test('the recovery fallback cannot restore the old event listeners or trigger text',()=>{
 assert.equal(defaults.stopHookEnabled,false);assert.equal(defaults.postModelRequestHookEnabled,false);assert.deepEqual(defaults.triggerPatterns,[]);assert.equal(defaults.composerRetryAttempts,5);
 assert.deepEqual(defaults.goalTest,defaultTest);
});

test('explicit personal choices remain effective and reading never rewrites them',t=>{
 const raw={configSchemaVersion:2,enabled:true,scanEnabled:false,stopHookEnabled:true,postModelRequestHookEnabled:true,triggerPatterns:['PERSONAL_RULE'],goalTest:{question:'Personal question',expectedAnswer:'personal-answer'},goalInspection:{enabled:true}};
 const {file}=fixture(t,raw),before=fs.readFileSync(file),settings=config(file);readSettings(file);
 assert.equal(settings.scanEnabled,false);assert.equal(settings.stopHookEnabled,true);assert.equal(settings.postModelRequestHookEnabled,true);
 assert.deepEqual(settings.triggerPatterns,raw.triggerPatterns);assert.equal(settings.goalTest.question,raw.goalTest.question);assert.equal(settings.goalTest.expectedAnswer,raw.goalTest.expectedAnswer);assert.equal(settings.goalInspection.enabled,true);
 assert.deepEqual(fs.readFileSync(file),before);
 assert.equal(hookStatus({session_id:'source',last_assistant_message:'PERSONAL_RULE'},settings,'Stop'),'matched');
 assert.equal(hookStatus({session_id:'source',turn_id:'failure',status:'failed',error:'PERSONAL_RULE'},settings,'PostModelRequest'),'matched');
});

test('the default scan still finds structured context failures and requires a passing IQ test',async t=>{
 const {root,file}=fixture(t),settings=config(file),calls=[];
 const failure={id:'failure',status:'failed',error:{code:'context_length_exceeded',message:'Context limit reached'},items:[]};
 const snapshot={thread:{id:'source',status:{type:'idle'}},turns:[failure]},goal={goal_id:'original',objective:'Keep working',status:'blocked',token_budget:null,tokens_used:1};
 let passed=false;
 const deps={read:async()=>structuredClone(snapshot),goal:()=>({...goal}),wait:async()=>{},log:()=>{},
  compact:async()=>{calls.push('compact');snapshot.turns.unshift({id:'compacted',status:'completed',items:[{type:'contextCompaction'}]});},
  goalTest:async(_snapshot,question)=>{assert.deepEqual(question,defaultTest);calls.push('test');return passed?{passed:true}:{passed:false,reason:'test_answer_incorrect'};},
  resume:async()=>{calls.push('resume');goal.status='active';}};
 const engine=new Recovery(settings,root,deps);
 assert.equal((await engine.stop({session_id:'source',last_assistant_message:'Context limit reached'})).status,'disabled');
 assert.equal((await engine.postModelRequest({session_id:'source',turn_id:'failure',status:'failed',error:failure.error})).status,'disabled');
 assert.deepEqual(calls,[]);
 assert.equal((await engine.scanOne('source')).status,'goal_test_failed');assert.equal(goal.status,'blocked');assert.deepEqual(calls,['compact','test']);
 passed=true;assert.equal((await engine.scanOne('source')).status,'recovered');assert.equal(goal.status,'active');assert.deepEqual(calls,['compact','test','test','resume']);
});
