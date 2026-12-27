const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {Recovery,hash,writeJson,readJson}=require('../lib/recovery.cjs'),{defaults}=require('./fixtures/recovery-config.cjs');
const failure={id:'recorded-failure',status:'failed',error:{message:defaults.triggerPatterns[0]},items:[]};
const empty=id=>({id,status:'interrupted',error:null,items:[]});
const compact={id:'new-compact',status:'completed',items:[{type:'contextCompaction',id:'summary'}]};
function fixture(t){
 const parent=fs.realpathSync(os.tmpdir()),root=fs.mkdtempSync(path.join(parent,'gtam-recorded-interruption-'));
 t.after(()=>{assert.equal(path.dirname(fs.realpathSync(root)),parent);assert.equal(fs.lstatSync(root).isSymbolicLink(),false);fs.rmSync(root,{recursive:true,force:true});});
 const goal={goal_id:'same-goal',objective:'Original objective',status:'blocked',token_budget:null,tokens_used:10,time_used_seconds:2};
 const current={thread:{id:'source',title:'Source',cwd:root,hostId:'local',model:'same-model',reasoningEffort:'max',status:{type:'idle'}},turns:[empty('empty-b'),empty('empty-a'),failure]};
 const file=path.join(root,'state',hash('source\n'+failure.id)+'.json');
 const record={id:'source',interruptionId:failure.id,status:'deferred',reason:'draft_present',commandAttempted:false,sourceCwd:root,sourceModel:'same-model',sourceEffort:'max',goalBefore:{goalId:goal.goal_id,objectiveHash:hash(goal.objective),tokenBudget:null,tokensUsed:10,timeUsedSeconds:2}};writeJson(file,record);
 writeJson(path.join(root,'pending',hash('source')+'.json'),{id:'source',stop:true,turnId:failure.id,requestFailed:true});
 const calls=[],reports=[],deps={read:async()=>structuredClone(current),goal:()=>({...goal}),log:()=>{},report:state=>reports.push(state),wait:async()=>{},compact:async()=>{calls.push('compact');current.turns.unshift(compact);},goalTest:async()=>{calls.push('test');return {passed:true,answer:'21'};},resume:async()=>{calls.push('resume');goal.status='active';}};
 return {root,goal,current,file,record,calls,reports,deps,engine:new Recovery({...defaults,enabled:true},root,deps),options:{stop:true,turnId:failure.id,requestFailed:true,retryGoalTest:true}};
}
test('a recorded failure behind consecutive empty interruptions completes compaction, IQ testing and Goal recovery',async t=>{
 const f=fixture(t);let passed=false;f.deps.goalTest=async()=>{f.calls.push('test');return passed?{passed:true,answer:'21'}:{passed:false,answer:'29',reason:'test_answer_incorrect'};};
 const job=await f.engine.recover('source',{...f.options,registerOnly:true});assert.equal(job.status,'queued');assert.equal(job.options.turnId,failure.id);assert.deepEqual(f.calls,[]);
 assert.equal((await f.engine.recover('source',job.options)).status,'goal_test_failed');assert.deepEqual(f.calls,['compact','test']);assert.equal(f.goal.status,'blocked');
 passed=true;assert.equal((await f.engine.scanOne('source')).status,'recovered');assert.deepEqual(f.calls,['compact','test','test','resume']);assert.equal(f.goal.goal_id,'same-goal');assert.equal(f.goal.status,'active');
 assert.equal(readJson(f.file).interruptionId,failure.id);assert.equal(fs.existsSync(path.join(f.root,'pending',hash('source')+'.json')),false);
});
test('a historical retry observes new compaction relative to the latest empty turn',async t=>{
 const f=fixture(t);f.deps.observeCompact=async(id,sourceTurn,settings,{onStarted})=>{assert.equal(id,'source');assert.equal(sourceTurn,'empty-b');const snapshot=structuredClone(f.current);await onStarted({compactionTurnId:compact.id,compactStartedAt:new Date().toISOString(),snapshot});return {status:'healthy',compactionTurnId:compact.id,snapshot};};
 assert.equal((await f.engine.recover('source',f.options)).status,'recovered');assert.deepEqual(f.calls,['compact','test','resume']);
});
test('a recorded failed compact on an empty interrupted turn retries from its exact persisted receipt',async t=>{
 const f=fixture(t);f.current.turns=[empty('empty-b'),failure];f.record.status='compact_failed';f.record.commandAttempted=true;f.record.compactionTurnId='empty-b';f.record.compactObservationReady=true;f.record.compactAttemptedChannel='desktop';writeJson(f.file,f.record);
 f.deps.compact=async(_snapshot,_settings,{onCommandAttempt})=>{f.calls.push('compact');onCommandAttempt({channel:'desktop'});f.current.turns=[compact,failure];return {commandAttempted:true,channel:'desktop'};};
 f.deps.observeCompact=async(_id,_source,_settings,{onStarted})=>{const snapshot=structuredClone(f.current);await onStarted({compactionTurnId:compact.id,compactStartedAt:new Date().toISOString(),snapshot});return {status:'healthy',compactionTurnId:compact.id,snapshot};};
 assert.equal((await f.engine.scanOne('source')).status,'recovered');assert.deepEqual(f.calls,['compact','test','resume']);
 assert.equal(readJson(f.file).compactAttemptCount,2);
});
test('legacy compact attempts are not guessed when multiple empty interruptions make the count ambiguous',async t=>{
 const f=fixture(t);f.record.status='compact_failed';f.record.commandAttempted=true;f.record.compactionTurnId='empty-b';f.record.compactObservationReady=true;writeJson(f.file,f.record);
 const result=await f.engine.scanOne('source');assert.equal(result.status,'manual_review');assert.equal(result.reason,'compact_retry_state_unknown');assert.deepEqual(f.calls,[]);
});
test('empty interruptions can be matched to a durable record even without a queued Hook',async t=>{
 const f=fixture(t);fs.unlinkSync(path.join(f.root,'pending',hash('source')+'.json'));assert.equal((await f.engine.scanOne('source')).status,'recovered');assert.deepEqual(f.calls,['compact','test','resume']);
});
for(const field of ['model','reasoningEffort'])test('historical context recovery continues with the current '+field,async t=>{
 const f=fixture(t);f.current.thread[field]='updated';
 f.deps.goalTest=async source=>{assert.equal(source.thread[field],'updated');f.calls.push('test');return {passed:true};};
 assert.equal((await f.engine.recover('source',f.options)).status,'recovered');assert.deepEqual(f.calls,['compact','test','resume']);
});
for(const scenario of ['missing-record','wrong-session','wrong-turn','changed-goal','changed-objective','changed-budget','progress-regressed','changed-project','paused-goal','new-content','new-error','missing-items','partial-items','incomplete-history'])test('historical matching protects '+scenario,async t=>{
 const f=fixture(t);
 if(scenario==='missing-record')fs.unlinkSync(f.file);
 else if(scenario==='wrong-session')f.record.id='other';
 else if(scenario==='wrong-turn')f.record.interruptionId='other';
 else if(scenario==='changed-goal')f.goal.goal_id='other';
 else if(scenario==='changed-objective')f.goal.objective='Other objective';
 else if(scenario==='changed-budget')f.goal.token_budget=100;
 else if(scenario==='progress-regressed')f.goal.tokens_used=9;
 else if(scenario==='changed-project')f.record.sourceCwd=path.join(f.root,'other');
 else if(scenario==='paused-goal')f.goal.status='paused';
 else if(scenario==='new-content')f.current.turns[1].items=[{type:'userMessage',text:'New work'}];
 else if(scenario==='new-error')f.current.turns[1].error={message:'Other failure'};
 else if(scenario==='missing-items')delete f.current.turns[1].items;
 else if(scenario==='partial-items')f.current.turns[1].nextItemCursor='unread';
 else if(scenario==='incomplete-history')f.current.evidence={completeness:'unknown',reason:'source_read_timeout'};
 if(scenario!=='missing-record')writeJson(f.file,f.record);
 const result=await f.engine.recover('source',f.options);assert.notEqual(result.status,'recovered');assert.notEqual(result.status,'queued');assert.deepEqual(f.calls,[]);
});
test('a late Hook cannot use an empty interruption to replay a historical failure',async t=>{
 const f=fixture(t);assert.equal((await f.engine.recover('source',{...f.options,retryGoalTest:false})).status,'changed');assert.deepEqual(f.calls,[]);
});
test('historical lookup preserves the protection against duplicate commands with unknown delivery',async t=>{
 const f=fixture(t);writeJson(f.file,{...f.record,status:'compact_unconfirmed',commandAttempted:true,reason:'delivery_unknown'});
 assert.equal((await f.engine.recover('source',f.options)).status,'compact_unconfirmed');assert.deepEqual(f.calls,[]);
});
test('new content arriving in an empty turn before execution cancels the historical retry',async t=>{
 const f=fixture(t),original=f.deps.read;let reads=0;f.deps.read=async()=>{if(++reads===2)f.current.turns[0].items.push({type:'userMessage',text:'New request'});return original();};
 assert.equal((await f.engine.recover('source',f.options)).status,'changed');assert.deepEqual(f.calls,[]);
});
