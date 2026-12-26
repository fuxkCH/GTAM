const test=require("node:test"),assert=require("node:assert/strict"),fs=require("node:fs"),os=require("node:os"),path=require("node:path");
const {Recovery}=require("../lib/recovery.cjs");
const {defaults}=require('./fixtures/recovery-config.cjs');
function fixture(t){
 const root=fs.mkdtempSync(path.join(os.tmpdir(),"compact-retest-"));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 const failure={id:"interruption",status:"failed",error:{message:defaults.triggerPatterns[0]},items:[]};
 const snapshot={thread:{id:"source",title:"业务聊天",status:{type:"idle"},model:"model",reasoningEffort:"max"},turns:[failure]};
 const goal={goal_id:"original-goal",objective:"Preserve this objective",token_budget:5000,tokens_used:90,status:"blocked"},calls=[],reports=[];
 let attempts=0;
 const deps={read:async()=>structuredClone(snapshot),goal:()=>({...goal}),log:()=>{},report:state=>reports.push(structuredClone(state)),wait:async()=>{},
  compact:async()=>{calls.push("compact");snapshot.turns.unshift({id:"compaction",status:"completed",items:[{type:"contextCompaction"}]});},
  goalTest:async()=>{attempts++;calls.push("test");return {threadId:"fresh-test-"+attempts,passed:attempts>1,reason:attempts>1?undefined:"test_answer_incorrect",answer:attempts>1?"21":"29"};},
  resume:async()=>{calls.push("resume");goal.status="active";}};
 return {root,snapshot,goal,calls,reports,deps,get attempts(){return attempts;},engine:new Recovery({...defaults,enabled:true},root,deps),hook:{session_id:"source",turn_id:"interruption",last_assistant_message:defaults.triggerPatterns[0]}};
}
test("the next fallback scan creates a fresh test and resumes after a correct answer without another compact",async t=>{
 const f=fixture(t);assert.equal((await f.engine.scanOne("source")).status,"goal_test_failed");assert.equal(f.goal.status,"blocked");
 assert.equal((await f.engine.scanOne("source")).status,"recovered");assert.equal(f.attempts,2);
 assert.deepEqual(f.calls,["compact","test","test","resume"]);assert.equal(f.goal.goal_id,"original-goal");assert.equal(f.goal.token_budget,5000);assert.equal(f.goal.tokens_used,90);
 const failed=f.reports.find(row=>row.status==="goal_test_failed"),passed=f.reports.find(row=>row.status==="goal_test_passed");
 assert.equal(failed.goalTest.answer,"29");assert.equal(failed.goalTestExpectedAnswer,"21");assert.equal(failed.goalTestAttempt,1);assert.equal(passed.goalTestAttempt,2);
});
test("repeated Hook events reuse the failed result; only a scan may retry it",async t=>{
 const f=fixture(t);await f.engine.stop(f.hook);
 for(let i=0;i<3;i++)assert.equal((await f.engine.stop(f.hook)).status,"goal_test_failed");
 assert.equal(f.attempts,1);assert.equal(f.goal.status,"blocked");
 assert.equal((await f.engine.scanOne("source")).status,"recovered");assert.equal(f.attempts,2);
});
test("a legacy cached failure from before the upgrade is retried without deleting recovery state",async t=>{
 const f=fixture(t);await f.engine.scanOne("source");
 const {hash,readJson,writeJson}=require("../lib/recovery.cjs"),file=path.join(f.root,"state",hash("source\ninterruption")+".json"),state=readJson(file);
 for(const key of ["goalTestAttempt","goalTestExpectedAnswer","sourceTitle"])delete state[key];writeJson(file,state);
 const upgraded=new Recovery({...defaults,enabled:true},f.root,f.deps);
 assert.equal((await upgraded.scanOne("source")).status,"recovered");assert.equal(f.attempts,2);assert.equal(readJson(file).goalTestAttempt,2);
});
test("a failed test of an already observed active compact is retried by the next scan",async t=>{
 const f=fixture(t);
 f.deps.compact=async()=>{f.calls.push("compact");f.snapshot.thread.status.type="active";f.snapshot.turns.unshift({id:"compaction",status:"inProgress",items:[]});};
 f.deps.observeCompact=async(id,interruption,settings,{onStarted})=>{await onStarted({snapshot:structuredClone(f.snapshot),compactionTurnId:"compaction"});return {status:"healthy",snapshot:structuredClone(f.snapshot),compactionTurnId:"compaction"};};
 assert.equal((await f.engine.scanOne("source")).status,"goal_test_failed");
 assert.equal((await f.engine.scanOne("source")).status,"recovered");assert.deepEqual(f.calls,["compact","test","test","resume"]);
});
test("a passing cached result is retained when only the Goal resume needs another attempt",async t=>{
 const f=fixture(t);f.deps.goalTest=async()=>{f.calls.push("test");return {passed:true,answer:"21",threadId:"one-test"};};
 let attempts=0;f.deps.resume=async()=>{attempts++;if(attempts===1)throw Object.assign(new Error("button_unavailable"),{safeToRetry:true});f.goal.status="active";};
 assert.equal((await f.engine.scanOne("source")).status,"deferred");assert.equal((await f.engine.scanOne("source")).status,"recovered");
 assert.equal(f.calls.filter(item=>item==="test").length,1);
});
test("a retry never resumes newer work, a changed model or Goal, or a failed compact",async t=>{
 for(const change of ["turn","model","goal","compact"]){
  const f=fixture(t);await f.engine.scanOne("source");
  f.deps.goalTest=async()=>{
   if(change==="turn")f.snapshot.turns.unshift({id:"new-user-turn",status:"completed",items:[{type:"userMessage"}]});
   if(change==="model")f.snapshot.thread.model="different-model";
   if(change==="goal")f.goal.objective="User changed the goal";
   if(change==="compact"){f.snapshot.turns[0].status="failed";f.snapshot.turns[0].error={message:"late error"};}
   return {passed:true,answer:"21"};
  };
  assert.notEqual((await f.engine.scanOne("source")).status,"recovered",change);assert.equal(f.goal.status,"blocked",change);assert.ok(!f.calls.includes("resume"),change);
 }
});
test("ownership and transcript validation failures are never turned into automatic repeated tests",async t=>{
 const f=fixture(t);let attempts=0;f.deps.goalTest=async()=>{attempts++;return {passed:false,reason:"test_chat_not_owned"};};
 await f.engine.scanOne("source");await f.engine.scanOne("source");assert.equal(attempts,1);assert.equal(f.goal.status,"blocked");
});
test("an incorrect answer with a cleanup safety failure is retained for inspection rather than accumulating tests",async t=>{
 const f=fixture(t);let attempts=0;f.deps.goalTest=async()=>{attempts++;return {passed:false,reason:"test_answer_incorrect",cleanupError:"test_used_tools"};};
 await f.engine.scanOne("source");await f.engine.scanOne("source");assert.equal(attempts,1);assert.equal(f.goal.status,"blocked");
});
test("a result notification failure cannot bypass the gate or stop a later scan",async t=>{
 const f=fixture(t);f.deps.report=()=>{throw new Error("notifications disabled by Windows");};
 assert.equal((await f.engine.scanOne("source")).status,"goal_test_failed");assert.equal(f.goal.status,"blocked");
 assert.equal((await f.engine.scanOne("source")).status,"recovered");
});
test("a restarted recovery reuses the pending IQ object after observation timed out",async t=>{
 const f=fixture(t),receipt={threadId:'still-running',directoryName:'compact-model-test-12345678-abc',startedAt:new Date().toISOString()};let tests=0;
 f.deps.goalTest=async(snapshot,settings,options)=>{tests++;if(tests===1){await options.onCreated(receipt);return {passed:false,outcome:'invalid',validity:'invalid',reason:'test_timeout',lifecycle:'timeout_unknown',threadId:receipt.threadId};}assert.deepEqual(options.existing,receipt);return {passed:true,answer:'21',lifecycle:'completed',threadId:receipt.threadId};};
 assert.equal((await f.engine.scanOne('source')).status,'goal_test_pending');const first=f.reports.findLast(row=>row.status==='goal_test_pending');assert.deepEqual(first.goalTestRunning,receipt);assert.equal(first.goalTestAttempt,1);assert.equal(f.goal.status,'blocked');
 const restarted=new Recovery({...defaults,enabled:true},f.root,f.deps);assert.equal((await restarted.scanOne('source')).status,'recovered');assert.equal(tests,2);assert.equal(f.calls.filter(value=>value==='compact').length,1);assert.equal(f.reports.findLast(row=>row.status==='goal_test_passed').goalTestAttempt,1);
});
test("restart preserves the creation request key when the running-object callback never committed",async t=>{
 const f=fixture(t),keys=[];f.deps.goalTest=async(snapshot,settings,options)=>{keys.push(options.requestKey);return keys.length===1?{passed:false,lifecycle:'timeout_unknown',reason:'state_write_failed',threadId:'audited-test'}:{passed:true,lifecycle:'completed',answer:'21',threadId:'audited-test'};};
 assert.equal((await f.engine.scanOne('source')).status,'goal_test_pending');assert.equal((await new Recovery({...defaults,enabled:true},f.root,f.deps).scanOne('source')).status,'recovered');assert.equal(keys.length,2);assert.equal(keys[0],keys[1]);assert.equal(f.reports.findLast(row=>row.status==='goal_test_passed').goalTestAttempt,1);
});
test('an unknown scan preserves the original pending Hook turn and request provenance',async t=>{
 const f=fixture(t),{hash,writeJson,readJson}=require('../lib/recovery.cjs'),file=path.join(f.root,'pending',hash('source')+'.json');writeJson(file,{id:'source',stop:true,turnId:'interruption',requestFailed:true});f.snapshot.evidence={completeness:'unknown',reason:'source_items_missing'};assert.equal((await f.engine.scanOne('source')).status,'evidence_pending');assert.deepEqual(readJson(file),{id:'source',stop:true,turnId:'interruption',requestFailed:true,evidencePending:true});assert.deepEqual(f.calls,[]);
});
test("unknown source evidence remains pending and the next complete read can recover",async t=>{
 const f=fixture(t),{readJson,hash}=require('../lib/recovery.cjs');f.snapshot.evidence={completeness:'unknown',reason:'source_item_page_changed'};
 const pending=await f.engine.scanOne('source');assert.equal(pending.status,'evidence_pending');assert.equal(pending.reason,'source_item_page_changed');assert.deepEqual(f.calls,[]);assert.equal(readJson(path.join(f.root,'pending',hash('source')+'.json')).id,'source');
 f.snapshot.evidence={completeness:'complete'};f.deps.goalTest=async()=>({passed:true});assert.equal((await f.engine.scanOne('source')).status,'recovered');assert.equal(f.goal.status,'active');
});

test("a later scan starts a new request after creation reconciliation stays unknown and preserves the original Goal",async t=>{
 const f=fixture(t),keys=[];let leases=0,releases=0;
 f.deps.acquireModelTestLease=async options=>{
  leases++;
  if(leases===2)assert.equal(options.retryCreation,true);
  return {retryCreation:leases===2,release:async()=>{releases++;}};
 };
 f.deps.goalTest=async(snapshot,settings,options)=>{
  keys.push(options.requestKey);
  return keys.length===1?{passed:false,lifecycle:'timeout_unknown',reason:'creation_response_lost',creationId:'lost-intent'}:{passed:true,lifecycle:'completed',answer:'21',threadId:'new-test'};
 };
 assert.equal((await f.engine.scanOne('source')).status,'goal_test_pending');
 assert.equal(f.goal.status,'blocked');
 const restarted=new Recovery({...defaults,enabled:true},f.root,f.deps);
 assert.equal((await restarted.scanOne('source')).status,'recovered');
 assert.notEqual(keys[0],keys[1]);assert.equal(releases,2);
 assert.equal(f.reports.findLast(row=>row.status==='goal_test_passed').goalTestAttempt,2);
 assert.equal(f.calls.filter(value=>value==='compact').length,1);
 assert.equal(f.goal.goal_id,'original-goal');assert.equal(f.goal.token_budget,5000);assert.equal(f.goal.tokens_used,90);
});
