const test=require("node:test"),assert=require("node:assert/strict"),fs=require("node:fs"),os=require("node:os"),path=require("node:path");
const {Recovery}=require("../lib/recovery.cjs");
const {defaults}=require('./fixtures/recovery-config.cjs');
function fixture(t){
 const root=fs.mkdtempSync(path.join(os.tmpdir(),"compact-parallel-gate-"));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 const failure={id:"failure",status:"failed",error:{message:defaults.triggerPatterns[0]},items:[]};
 const snapshot={thread:{id:"source",status:{type:"idle"},model:"model",reasoningEffort:"max"},turns:[failure]};
 const goal={goal_id:"original",objective:"preserve",token_budget:null,tokens_used:1,status:"blocked"},calls=[];
 let releaseObservation,testStarted;
 const started=new Promise(resolve=>testStarted=resolve);
 const deps={read:async()=>structuredClone(snapshot),goal:()=>({...goal}),log:()=>{},wait:async()=>{throw new Error("Must not wait for compact success");},
  compact:async()=>{calls.push("compact");snapshot.thread.status.type="active";snapshot.turns=[{id:"compact",status:"inProgress",items:[]},failure];},
  observeCompact:async(id,interruption,settings,{onStarted})=>{assert.equal(settings.compactObservationSeconds,30);await onStarted({snapshot:structuredClone(snapshot),compactionTurnId:"compact"});calls.push("observe");await new Promise(resolve=>releaseObservation=resolve);return {status:"healthy",snapshot:structuredClone(snapshot),compactionTurnId:"compact"};},
  goalTest:async()=>{calls.push("test");testStarted();return {passed:true};},resume:async()=>{calls.push("resume");goal.status="active";}};
 return {snapshot,goal,calls,deps,started,releaseObservation:()=>releaseObservation(),engine:new Recovery({...defaults,enabled:true},root,deps)};
}
test("the independent test runs during observation and resume does not require compact success",async t=>{
 const f=fixture(t),result=f.engine.scanOne("source");await Promise.race([f.started,result.then(()=>{throw new Error("Test never started during observation");})]);
 assert.ok(f.calls.includes("test"));assert.ok(!f.calls.includes("resume"));f.releaseObservation();
 assert.equal((await result).status,"recovered");assert.equal(f.goal.status,"active");assert.equal(f.snapshot.turns[0].status,"inProgress");
});
test("a wrong independent answer cannot be bypassed by a healthy compact observation",async t=>{
 const f=fixture(t);f.deps.goalTest=async()=>({passed:false,reason:"test_answer_incorrect"});
 f.deps.observeCompact=async(id,source,settings,{onStarted})=>{await onStarted({snapshot:structuredClone(f.snapshot),compactionTurnId:"compact"});return {status:"healthy",snapshot:structuredClone(f.snapshot),compactionTurnId:"compact"};};
 assert.equal((await f.engine.scanOne("source")).status,"goal_test_failed");assert.equal(f.goal.status,"blocked");assert.ok(!f.calls.includes("resume"));
});
test("a compact error prevents resume even when the concurrent independent test passed",async t=>{
 const f=fixture(t);f.deps.observeCompact=async(id,source,settings,{onStarted})=>{await onStarted({snapshot:structuredClone(f.snapshot),compactionTurnId:"compact"});return {status:"compact_failed",reason:"compact failed"};};
 assert.equal((await f.engine.scanOne("source")).status,"compact_failed");assert.equal(f.goal.status,"blocked");assert.ok(!f.calls.includes("resume"));
});
test("a late compact failure after the observation still prevents resume while a slower test finishes",async t=>{
 const f=fixture(t);let finishTest,started;const testStarted=new Promise(resolve=>started=resolve);f.deps.goalTest=()=>{started();return new Promise(resolve=>finishTest=resolve);};
 f.deps.observeCompact=async(id,source,settings,{onStarted})=>{await onStarted({snapshot:structuredClone(f.snapshot),compactionTurnId:"compact"});return {status:"healthy",snapshot:structuredClone(f.snapshot),compactionTurnId:"compact"};};
 const result=f.engine.scanOne("source");await Promise.race([testStarted,result.then(()=>{throw new Error("Test never started during observation");})]);
 f.snapshot.turns[0].status="failed";f.snapshot.turns[0].error={message:"late compact failure"};finishTest({passed:true});
 assert.equal((await result).status,"compact_failed");assert.equal(f.goal.status,"blocked");assert.ok(!f.calls.includes("resume"));
});
test("a model switch during parallel observation invalidates the original model test",async t=>{
 const f=fixture(t),result=f.engine.scanOne("source");await Promise.race([f.started,result.then(()=>{throw new Error("Test never started");})]);
 f.snapshot.thread.model="changed-model";f.releaseObservation();assert.equal((await result).status,"goal_test_changed");assert.equal(f.goal.status,"blocked");
 assert.equal((await f.engine.scanOne("source")).status,"recovered");assert.equal(f.calls.filter(call=>call==="test").length,2);assert.equal(f.calls.filter(call=>call==="compact").length,1);
});
test("an unconfirmed start never creates a model test or resumes the Goal",async t=>{
 const f=fixture(t);f.deps.observeCompact=async()=>({status:"compact_unconfirmed",reason:"compact_not_started"});
 assert.equal((await f.engine.scanOne("source")).status,"compact_unconfirmed");assert.deepEqual(f.calls,["compact"]);assert.equal(f.goal.status,"blocked");
});
test("an unavailable resume button defers and retries without waiting for compact success or repeating the test",async t=>{
 const f=fixture(t);let resumeAttempts=0;
 f.deps.resume=async()=>{resumeAttempts++;if(resumeAttempts===1)throw Object.assign(new Error("resume_button_not_unique"),{safeToRetry:true});f.goal.status="active";};
 const first=f.engine.scanOne("source");await Promise.race([f.started,first.then(()=>{throw new Error("Test never started");})]);f.releaseObservation();
 assert.equal((await first).status,"deferred");assert.equal(f.goal.status,"blocked");
 assert.equal((await f.engine.scanOne("source")).status,"recovered");assert.equal(resumeAttempts,2);assert.equal(f.calls.filter(x=>x==="compact").length,1);assert.equal(f.calls.filter(x=>x==="test").length,1);
});
test("a deferred active compact cannot resume a changed Goal or newer user work",async t=>{
 for(const change of ["goal","turn"]){
  const f=fixture(t);let attempts=0;f.deps.resume=async()=>{attempts++;throw Object.assign(new Error("resume_button_not_unique"),{safeToRetry:true});};
  const first=f.engine.scanOne("source");await Promise.race([f.started,first.then(()=>{throw new Error("Test never started");})]);f.releaseObservation();assert.equal((await first).status,"deferred");
  if(change==="goal")f.goal.objective="User replaced this objective";else f.snapshot.turns.unshift({id:"new-user-turn",status:"inProgress",items:[{type:"userMessage"}]});
  assert.equal((await f.engine.scanOne("source")).status,change==="goal"?"goal_changed":"running");assert.equal(attempts,1);assert.equal(f.goal.status,"blocked");
 }
});
test("an observed failed compact does not prevent a later verified single retry",async t=>{
 const f=fixture(t);let commands=0;
 f.deps.compact=async()=>{commands++;f.calls.push("compact");f.snapshot.thread.status.type="active";f.snapshot.turns.unshift({id:"compact-"+commands,status:"inProgress",items:[]});};
 f.deps.observeCompact=async(id,source,settings,{onStarted})=>{
  const turn=f.snapshot.turns[0];await onStarted({snapshot:structuredClone(f.snapshot),compactionTurnId:turn.id});
  if(commands===1){f.snapshot.thread.status.type="idle";turn.status="failed";turn.error={message:"Error running remote compact task: temporarily unavailable"};return {status:"compact_failed",reason:turn.error.message};}
  return {status:"healthy",snapshot:structuredClone(f.snapshot),compactionTurnId:turn.id};
 };
 assert.equal((await f.engine.scanOne("source")).status,"compact_failed");
 assert.equal((await f.engine.scanOne("source")).status,"recovered");assert.equal(commands,2);
});
test("the real desktop resume path runs immediately after both gates despite typing and draft protection",async t=>{
 const f=fixture(t),actions=[];
 f.snapshot.thread.title="Business";
 f.deps.resume=async snapshot=>{
  await require("../lib/desktop.cjs").command({call:async(method,args)=>{assert.equal(method,"navigate_to_codex_page");assert.equal(args.threadId,"source");}},snapshot,{},"resume",{
   nativeImpl:async action=>{actions.push(action);if(action==="inspect")throw new Error("draft_present");if(action==="resume-goal")f.goal.status="active";return {};}
  });
 };
 const result=f.engine.scanOne("source");await f.started;assert.deepEqual(actions,[]);f.releaseObservation();
 assert.equal((await result).status,"recovered");assert.deepEqual(actions,["show","wait-main","wait-target","resume-goal"]);assert.equal(f.goal.status,"active");
});
