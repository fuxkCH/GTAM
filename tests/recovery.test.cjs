const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {matches, classify, Recovery, Scheduler,readJson,hash} = require("../lib/recovery.cjs");
const {defaults}=require('./fixtures/recovery-config.cjs');
const {taskFile,createTask,readTask,writeTask}=require("../lib/task-state.cjs");

const failure = {id:"failed-1",status:"failed",error:{message:'limit: '+defaults.triggerPatterns[0]},items:[]};
const compaction = {id:"compact-1",status:"completed",items:[{type:"contextCompaction",id:"item-1"}]};
const goal = {goal_id:"original-goal",objective:"keep the existing objective",status:"blocked",token_budget:100000,tokens_used:91};
function fixture(t) {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),"compact-recovery-"));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  let current={thread:{id:"chat-1",title:"Business chat",status:{type:"idle"}},turns:[failure]};
  let currentGoal={...goal};
  const calls=[];
  const deps={
    read:async()=>structuredClone(current),
    goal:()=>({...currentGoal}),
    goalTest:async()=>({passed:true}),
    wait:async()=>{},
    compact:async target=>{calls.push(["compact",target.thread.id]);current.turns=[compaction,failure];},
    resume:async()=>{calls.push(["resume"]);currentGoal.status="active";},
    log:()=>{}
  };
  return {root,deps,calls,get current(){return current;},set current(v){current=v;},get goal(){return currentGoal;},engine:new Recovery({...defaults,enabled:true},root,deps)};
}
test("default fallback interval is five minutes",()=>assert.equal(defaults.scanIntervalSeconds,300));
test("regex matching is bounded even for catastrophic backtracking",()=>{
  assert.equal(matches("Trigger_123",{...defaults,matchMode:"regex",triggerPatterns:["trigger_[0-9]+"]}),true);
  const started=Date.now();assert.equal(matches("a".repeat(12000)+"!",{...defaults,matchMode:"regex",triggerPatterns:["(a+)+$"]}),false);
  assert.ok(Date.now()-started<2000);
});
test("scan finds actual interruption and ignores running or unrelated chats",()=>{
  assert.equal(classify({thread:{status:{type:"idle"}},turns:[failure]},goal,defaults).interruptionId,"failed-1");
  assert.equal(classify({thread:{status:{type:"active"}},turns:[failure]},goal,defaults),null);
  assert.equal(classify({thread:{status:{type:"idle"}},turns:[{...failure,error:{message:"network error"}}]},goal,defaults),null);
});
test("already compacted interruption needs goal resume only",()=>{
  const result=classify({thread:{status:{type:"idle"}},turns:[compaction,failure]},goal,defaults);
  assert.equal(result.compacted,true);
  assert.equal(result.interruptionId,"failed-1");
  assert.equal(classify({thread:{status:{type:"idle"}},turns:[{id:"new",status:"completed",items:[{type:"userMessage"}]},compaction,failure]},goal,defaults),null);
});
const failedCompact={id:"compact-failed-1",status:"failed",error:{message:"Error running remote compact task: unexpected status 503 Service Unavailable"},items:[]};
test("failed native compactions do not hide the preceding matching interruption",()=>{
  const snapshot={thread:{status:{type:"idle"}},turns:[failedCompact,{...failedCompact,id:"compact-failed-0"},failure]};
  const result=classify(snapshot,goal,defaults);
  assert.equal(result?.interruptionId,failure.id);
  assert.equal(result.failedCompactionTurnId,failedCompact.id);
  assert.equal(result.compacted,false);
  snapshot.turns.unshift(compaction);
  assert.equal(classify(snapshot,goal,defaults)?.compacted,true);
  assert.equal(classify(snapshot,goal,defaults)?.interruptionId,failure.id);
});
test("ordinary failures and new user input cannot bridge to an old interruption",()=>{
  for(const latest of [{...failedCompact,error:{message:"unexpected status 503 Service Unavailable"}},{...failedCompact,items:[{type:"userMessage"}]},{id:"new",status:"interrupted",items:[]}]){
    assert.equal(classify({thread:{status:{type:"idle"}},turns:[latest,failure]},goal,defaults),null);
  }
});
test("only a newly confirmed failed compaction permits retrying an uncertain command",async t=>{
  const f=fixture(t);f.deps.compact=async()=>{f.calls.push(["compact"]);};
  assert.equal((await f.engine.scanOne("chat-1")).status,"compact_unconfirmed");
  f.current.turns=[failedCompact,failure];
  assert.equal((await f.engine.scanOne("chat-1")).status,"compact_unconfirmed");
  assert.equal((await f.engine.scanOne("chat-1")).status,"compact_unconfirmed");
  assert.equal(f.calls.length,2);
  f.current.turns=[{...failedCompact,id:"compact-failed-2"},failedCompact,failure];
  f.deps.compact=async()=>{f.calls.push(["compact"]);f.current.turns=[compaction,...f.current.turns];};
  const outcome=await f.engine.scanOne("chat-1");if(outcome.status!=="recovered")throw new Error(JSON.stringify({outcome,state:readJson(path.join(f.root,'state',hash('chat-1\nfailed-1')+'.json'))}));
  assert.deepEqual(f.calls,[["compact"],["compact"],["compact"],["resume"]]);
});
test("Stop targets its source session and shares deduplication with scan",async t=>{
  const f=fixture(t);
  const hook={session_id:"chat-1",last_assistant_message:defaults.triggerPatterns[0],stop_hook_active:false};
  const results=await Promise.all([f.engine.stop(hook),f.engine.scanOne("chat-1")]);
  assert.deepEqual(f.calls,[["compact","chat-1"],["resume"]]);
  assert.ok(results.some(r=>r.status==="recovered"));
  assert.equal((await f.engine.stop(hook)).status,"duplicate");
  assert.equal(f.goal.goal_id,goal.goal_id);
  assert.equal(f.goal.objective,goal.objective);
  assert.equal(f.goal.token_budget,goal.token_budget);
  assert.equal(f.goal.tokens_used,goal.tokens_used);
});
test("Stop mismatch and recursion suppression cause no desktop work",async t=>{
  const f=fixture(t);
  assert.equal((await f.engine.stop({session_id:"chat-1",last_assistant_message:"done"})).status,"no_match");
  assert.equal((await f.engine.stop({session_id:"chat-1",last_assistant_message:defaults.triggerPatterns[0],stop_hook_active:true})).status,"recursive");
  assert.deepEqual(f.calls,[]);
});
test("late Stop cannot compact a newer unrelated turn",async t=>{
  const f=fixture(t);f.current.turns=[{id:"new",status:"completed",items:[{type:"agentMessage",text:"Finished normally"}]}];
  assert.equal((await f.engine.stop({session_id:"chat-1",turn_id:"old",last_assistant_message:defaults.triggerPatterns[0]})).status,"no_match");
  assert.deepEqual(f.calls,[]);
});
test("paused Goal after matching interruption is resumed without compaction twice",async t=>{
  const f=fixture(t);f.goal.status="paused";f.current.turns=[compaction,failure];
  assert.equal((await f.engine.scanOne("chat-1")).status,"recovered");
  assert.deepEqual(f.calls,[["resume"]]);
});
test("unconfirmed command never resumes Goal or automatically sends again",async t=>{
  const f=fixture(t);f.deps.compact=async()=>{f.calls.push(["compact"]);};
  assert.equal((await f.engine.scanOne("chat-1")).status,"compact_unconfirmed");
  const pending=await f.engine.scanOne("chat-1");
  assert.equal(pending.status,"compact_unconfirmed");assert.equal(pending.requiresReview,true);
  assert.deepEqual(f.calls,[["compact"]]);
  assert.equal(f.goal.status,"blocked");
});
test("a later confirmed compaction reconciles a stopped worker without repeating the command",async t=>{
  const f=fixture(t);f.deps.compact=async()=>{f.calls.push(["compact"]);};
  assert.equal((await f.engine.scanOne("chat-1")).status,"compact_unconfirmed");
  f.current.turns=[compaction,failure];
  assert.equal((await f.engine.scanOne("chat-1")).status,"recovered");
  assert.deepEqual(f.calls,[["compact"],["resume"]]);
});
test("draft rejection is retryable and sends no command",async t=>{
  const f=fixture(t);f.deps.compact=async()=>{throw Object.assign(new Error("draft_present"),{safeToRetry:true});};
  assert.equal((await f.engine.scanOne("chat-1")).status,"deferred");
  assert.equal(f.goal.status,"blocked");
  f.deps.compact=async()=>{f.current.turns=[compaction,failure];};
  assert.equal((await f.engine.scanOne("chat-1")).status,"recovered");
});
test("recovery writes a durable task record before side effects and advances its phase",async t=>{
  const f=fixture(t);f.deps.compact=async()=>{const task=readTask(taskFile(f.root,'chat-1\nfailed-1'));if(task.phase!=='preparing_command')throw new Error('phase='+JSON.stringify(task));f.current.turns=[compaction,failure];};
  const outcome=await f.engine.scanOne("chat-1");if(outcome.status!=="recovered")throw new Error(JSON.stringify({outcome,state:readJson(path.join(f.root,'state',hash('chat-1\nfailed-1')+'.json'))}));
  const task=readTask(taskFile(f.root,'chat-1\nfailed-1'));assert.equal(task.kind,undefined);assert.equal(task.jobKind,'exception_recovery');assert.equal(task.sourceThreadId,'chat-1');assert.equal(task.interruptionId,'failed-1');assert.equal(task.commandReceipt.commandAttempted,true);assert.equal(task.phase,'resolved');assert.equal(task.roundIndex,0);
});
test("a canonical send receipt survives a missing legacy state file without a second command",async t=>{
  const f=fixture(t),file=taskFile(f.root,"chat-1\nfailed-1");writeTask(file,createTask({jobKind:"exception_recovery",jobKey:"chat-1\nfailed-1",sourceThreadId:"chat-1",phase:"command_pending",commandReceipt:{commandAttempted:true,channel:"native"}}));const bytes=fs.readFileSync(file);
  const result=await f.engine.scanOne("chat-1");assert.equal(result.status,"compact_unconfirmed");assert.equal(result.requiresReview,true);assert.deepEqual(f.calls,[]);assert.deepEqual(fs.readFileSync(file),bytes);
});
test("a newly acquired lease must recheck the canonical send receipt before dispatch",async t=>{
  const f=fixture(t),file=taskFile(f.root,"chat-1\nfailed-1");f.deps.acquireSessionLease=async()=>{writeTask(file,createTask({jobKind:"exception_recovery",jobKey:"chat-1\nfailed-1",sourceThreadId:"chat-1",phase:"command_pending",commandReceipt:{commandAttempted:true}}));return {release:async()=>true};};
  assert.equal((await f.engine.scanOne("chat-1")).status,"compact_unconfirmed");assert.deepEqual(f.calls,[]);
});
test("an unattempted canonical preparation can really continue after restart",async t=>{
  const f=fixture(t);writeTask(taskFile(f.root,"chat-1\nfailed-1"),createTask({jobKind:"exception_recovery",jobKey:"chat-1\nfailed-1",sourceThreadId:"chat-1",phase:"preparing_command",commandReceipt:{commandAttempted:false}}));
  assert.equal((await f.engine.scanOne("chat-1")).status,"recovered");assert.deepEqual(f.calls,[["compact","chat-1"],["resume"]]);
});
test("Goal resume commits its own durable intent and an unknown result cannot be resent",async t=>{
  const f=fixture(t),file=taskFile(f.root,"chat-1\nfailed-1");let attempts=0;f.current.turns=[compaction,failure];
  f.deps.resume=async(snapshot,settings,options)=>{await options.onCommandAttempt({channel:"native"});const task=readTask(file);assert.equal(task.phase,"resume_pending");assert.equal(task.pauseReceipt.resumeAttempted,true);attempts++;throw new Error("resume_reply_lost");};
  assert.equal((await f.engine.scanOne("chat-1")).status,"resume_unconfirmed");assert.equal(attempts,1);const result=await f.engine.scanOne("chat-1");assert.equal(result.status,"resume_unconfirmed");assert.equal(result.requiresReview,true);assert.equal(attempts,1);assert.equal(f.goal.status,"blocked");
});
test("a confirmed unsent Goal resume can retry with the original successful test",async t=>{
  const f=fixture(t);let attempts=0,tests=0;f.current.turns=[compaction,failure];f.deps.goalTest=async()=>{tests++;return {passed:true};};
  f.deps.resume=async(snapshot,settings,options)=>{await options.onCommandAttempt({channel:"desktop"});if(++attempts===1)throw Object.assign(new Error("resume_button_not_unique"),{commandAttempted:false,safeToRetry:true});f.goal.status="active";};
  assert.equal((await f.engine.scanOne("chat-1")).status,"deferred");assert.equal((await f.engine.scanOne("chat-1")).status,"recovered");assert.equal(tests,1);assert.equal(attempts,2);
});
for(const reason of ['test_no_reply','test_turn_failed','test_answer_incorrect'])test('a compact recovery retries '+reason+' despite a separate test cleanup failure',async t=>{
 const f=fixture(t);let tests=0;
 f.deps.goalTest=async()=>++tests===1?{passed:false,reason,cleanupError:'test_conditional_delete_unavailable',lifecycle:'completed'}:{passed:true,lifecycle:'completed'};
 assert.equal((await f.engine.scanOne('chat-1')).status,'goal_test_failed');assert.equal(f.goal.status,'blocked');
 const result=await f.engine.scanOne('chat-1');assert.equal(result.status,'recovered');assert.equal(tests,2);assert.deepEqual(f.calls,[["compact","chat-1"],["resume"]]);
});
for(const [phase,status] of [["resolved","duplicate"],["superseded","changed"],["manual_review","manual_review"]])test("canonical "+phase+" is authoritative without a legacy file",async t=>{
  const f=fixture(t),file=taskFile(f.root,"chat-1\nfailed-1");writeTask(file,createTask({jobKind:"exception_recovery",jobKey:"chat-1\nfailed-1",sourceThreadId:"chat-1",phase}));const bytes=fs.readFileSync(file);
  assert.equal((await f.engine.scanOne("chat-1")).status,status);assert.deepEqual(f.calls,[]);assert.deepEqual(fs.readFileSync(file),bytes);
});
test("a busy session lease defers recovery before desktop work and leaves a periodic retry source",async t=>{
  const f=fixture(t);let released=false;
  f.deps.acquireSessionLease=async()=>null;
  const outcome=await f.engine.scanOne("chat-1");
  assert.equal(outcome.status,"busy");assert.deepEqual(f.calls,[]);
  assert.deepEqual(readTask(taskFile(f.root,"chat-1\nfailed-1")),{kind:"missing"});
  assert.ok(fs.existsSync(path.join(f.root,"pending",hash("chat-1")+".json")));
  f.deps.acquireSessionLease=async()=>({release:async()=>{released=true;}});
  f.deps.compact=async()=>{f.current.turns=[compaction,failure];};
  assert.equal((await f.engine.scanOne("chat-1")).status,"recovered");assert.equal(released,true);
});
test("a blocked new executor leaves an existing task byte-for-byte to its lease owner",async t=>{
  const f=fixture(t),file=taskFile(f.root,"chat-1\nfailed-1");
  writeTask(file,createTask({jobKind:"exception_recovery",jobKey:"chat-1\nfailed-1",sourceThreadId:"chat-1",phase:"command_pending",attemptIndex:2,commandReceipt:{commandAttempted:true,channel:"native"}}));
  const before=fs.readFileSync(file);f.deps.acquireSessionLease=async()=>null;
  const outcome=await f.engine.scanOne("chat-1");
  assert.equal(outcome.status,"busy");assert.deepEqual(fs.readFileSync(file),before);
  assert.ok(fs.existsSync(path.join(f.root,"pending",hash("chat-1")+".json")));
});
test("desktop-lock deferral writes its task before releasing the session to the next worker",async t=>{
  const f=fixture(t),file=taskFile(f.root,"chat-1\nfailed-1");fs.writeFileSync(path.join(f.root,"desktop.lock"),JSON.stringify({pid:process.pid}));
  f.deps.acquireSessionLease=async()=>({release:async()=>{writeTask(file,createTask({jobKind:"exception_recovery",jobKey:"chat-1\nfailed-1",sourceThreadId:"chat-1",phase:"command_pending",commandReceipt:{commandAttempted:true}}));}});
  assert.equal((await f.engine.scanOne("chat-1")).status,"busy");const saved=readTask(file);assert.equal(saved.phase,"command_pending");assert.equal(saved.commandReceipt.commandAttempted,true);
});
test("desktop-lock deferral preserves a task written before the session lease was acquired",async t=>{
  const f=fixture(t),file=taskFile(f.root,"chat-1\nfailed-1");fs.writeFileSync(path.join(f.root,"desktop.lock"),JSON.stringify({pid:process.pid}));let before;
  f.deps.acquireSessionLease=async()=>{writeTask(file,createTask({jobKind:"exception_recovery",jobKey:"chat-1\nfailed-1",sourceThreadId:"chat-1",phase:"command_pending",commandReceipt:{commandAttempted:true}}));before=fs.readFileSync(file);return {release:async()=>true};};
  assert.equal((await f.engine.scanOne("chat-1")).status,"busy");assert.deepEqual(fs.readFileSync(file),before);
});
test("a busy model-test lease does not create a temporary test or consume an attempt",async t=>{
  const f=fixture(t);let tests=0;
  f.deps.acquireModelTestLease=async()=>null;
  f.deps.goalTest=async()=>{tests++;return {passed:true,answer:"21"};};
  f.current.turns=[compaction,failure];
  const outcome=await f.engine.scanOne("chat-1");
  assert.equal(outcome.status,"deferred");assert.equal(tests,0);assert.equal(f.goal.status,"blocked");
  const task=readTask(taskFile(f.root,"chat-1\nfailed-1"));assert.equal(task.phase,"waiting_retry");assert.equal(task.attemptIndex,0);assert.equal(task.wakeOn,"scan");
  f.deps.acquireModelTestLease=async()=>({release:async()=>true});
  assert.equal((await f.engine.scanOne("chat-1")).status,"recovered");assert.equal(tests,1);
});
test("an unreadable session-owner identity waits for a later scan instead of becoming manual review",async t=>{
  const f=fixture(t);f.deps.acquireSessionLease=async()=>{throw new Error("lease_owner_identity_unavailable");};
  const outcome=await f.engine.scanOne("chat-1");assert.equal(outcome.status,"deferred");assert.deepEqual(f.calls,[]);
  assert.deepEqual(readTask(taskFile(f.root,"chat-1\nfailed-1")),{kind:"missing"});assert.ok(fs.existsSync(path.join(f.root,"pending",hash("chat-1")+".json")));
  f.deps.acquireSessionLease=async()=>({release:async()=>true});f.deps.compact=async()=>{f.current.turns=[compaction,failure];};
  assert.equal((await f.engine.scanOne("chat-1")).status,"recovered");
});
test("a wrong independent answer prevents Goal resume and is retried once per fallback scan",async t=>{
  const f=fixture(t);let attempts=0;
  f.deps.goalTest=async()=>{attempts++;return {passed:false,reason:"test_answer_incorrect",answer:"22",threadId:"fresh-test"};};
  assert.equal((await f.engine.scanOne("chat-1")).status,"goal_test_failed");
  assert.equal(f.goal.status,"blocked");assert.deepEqual(f.calls,[["compact","chat-1"]]);
  assert.equal((await f.engine.scanOne("chat-1")).status,"goal_test_failed");assert.equal(attempts,2);
});
test("the Goal is checked again after a successful independent test",async t=>{
  const f=fixture(t);f.deps.goalTest=async()=>{f.goal.objective="user replaced objective";return {passed:true};};
  assert.equal((await f.engine.scanOne("chat-1")).status,"goal_changed");
  assert.equal(f.goal.status,"blocked");assert.deepEqual(f.calls,[["compact","chat-1"]]);
});
test("a model switch during the independent test schedules a fresh test before resume",async t=>{
  const f=fixture(t);let attempts=0;f.deps.goalTest=async source=>{if(++attempts===1)f.current.thread.model="new-model";else assert.equal(source.thread.model,"new-model");return {passed:true};};
  assert.equal((await f.engine.scanOne("chat-1")).status,"goal_test_changed");
  assert.equal(f.goal.status,"blocked");
  assert.equal((await f.engine.scanOne("chat-1")).status,"recovered");assert.equal(attempts,2);
});
test("scanner runs on startup then schedules configured interval, without overlapping scans",async()=>{
  const timers=[];let scans=0,now=0;let finish;
  const scheduler=new Scheduler(async()=>{scans++;if(scans===2)await new Promise(r=>finish=r);},()=>({...defaults,enabled:true}),{now:()=>now,setTimeout:(f,ms)=>{timers.push({f,ms});return timers.length;},clearTimeout:()=>{}});
  await scheduler.start();assert.equal(scans,1);assert.equal(timers[0].ms,300000);
  now+=timers[0].ms;const tick=timers[0].f();assert.equal(scans,2);assert.equal(timers.length,1);finish();await tick;assert.equal(timers.length,2);
  scheduler.stop();
});
test("five-minute cadence includes time spent scanning",async()=>{
 let now=0,delay;
 const scheduler=new Scheduler(async()=>{now+=100000;},()=>({...defaults,enabled:true}),{now:()=>now,setTimeout:(f,ms)=>{delay=ms;return 1;},clearTimeout:()=>{}});
 await scheduler.start();assert.equal(delay,200000);scheduler.stop();
});
