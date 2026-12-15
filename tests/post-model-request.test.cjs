const test=require("node:test"),assert=require("node:assert/strict");
const fs=require("node:fs"),os=require("node:os"),path=require("node:path");
const {Recovery,readJson,hash}=require("../lib/recovery.cjs");
const {defaults}=require('./fixtures/recovery-config.cjs');
const trigger=defaults.triggerPatterns[0];
function fixture(t) {
 const root=fs.mkdtempSync(path.join(os.tmpdir(),"compact-post-model-"));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 const failure={id:"failed",status:"failed",error:{message:trigger},items:[]};
 let snapshot={thread:{id:"source",status:{type:"idle"}},turns:[failure]};
 const goal={goal_id:"original",objective:"preserve",status:"blocked",token_budget:null,tokens_used:91},calls=[];
 const deps={read:async id=>{assert.equal(id,"source");return structuredClone(snapshot);},goal:async()=>({...goal}),log:()=>{},wait:async()=>{},
  compact:async()=>{calls.push("compact");snapshot.turns=[{id:"compacted",status:"completed",items:[{id:"item",type:"contextCompaction"}]},failure];},
  goalTest:async()=>{calls.push("test");return {passed:true};},resume:async()=>{calls.push("resume");goal.status="active";}};
 const engine=new Recovery({...defaults,enabled:true},root,deps);
 const event={hook_event_name:"PostModelRequest",session_id:"source",turn_id:"failed",request_id:"request-1",status:"failed",error:trigger};
 return {root,deps,calls,goal,engine,event,get snapshot(){return snapshot;},set snapshot(value){snapshot=value;}};
}
test("manifest registers an asynchronous PostModelRequest event alongside Stop",()=>{
 const hooks=require("../hooks/hooks.json").hooks;
 assert.ok(hooks.Stop);assert.equal(hooks.PostModelRequest[0].hooks[0].async,true);
});
test("a failed request with matching error recovers its exact source and shares scan deduplication",async t=>{
 const f=fixture(t);
 assert.equal((await f.engine.postModelRequest(f.event)).status,"recovered");
 assert.deepEqual(f.calls,["compact","test","resume"]);
 assert.equal((await f.engine.scanOne("source")).status,"duplicate");
 assert.equal((await f.engine.stop({session_id:"source",turn_id:"failed",last_assistant_message:trigger})).status,"duplicate");
 assert.equal(f.goal.goal_id,"original");
});
test("successful, cancelled, unrelated and incomplete events never send a desktop command",async t=>{
 const f=fixture(t);
 for(const change of [{status:"completed"},{status:"cancelled"},{error:"network error"},{session_id:""},{turn_id:""},{error:null}]){
  assert.equal((await f.engine.postModelRequest({...f.event,...change})).status,"no_match");
 }
 assert.deepEqual(f.calls,[]);
});
test("structured error messages match configured text and regex patterns",async t=>{
 const f=fixture(t);f.engine.config.matchMode="regex";f.engine.config.triggerPatterns=["TEST_COMPACT_[0-9]+"];
 f.event.error={message:"TEST_COMPACT_921"};
 assert.equal((await f.engine.postModelRequest(f.event)).status,"recovered");
 assert.deepEqual(f.calls,["compact","test","resume"]);
});
test("late request failure cannot recover a newer or a normally completed turn",async t=>{
 const f=fixture(t);f.snapshot.turns=[{id:"newer",status:"failed",error:{message:trigger},items:[]}];
 assert.equal((await f.engine.postModelRequest(f.event)).status,"changed");
 f.snapshot.turns=[{id:"failed",status:"completed",items:[]}];
 assert.equal((await f.engine.postModelRequest(f.event)).status,"changed");
 assert.deepEqual(f.calls,[]);
});
test("the request event waits for its active source to commit the final failed turn",async t=>{
 const f=fixture(t);f.snapshot.thread.status.type="active";
 f.deps.wait=async id=>{assert.equal(id,"source");f.calls.push("idle");f.snapshot.thread.status.type="idle";};
 assert.equal((await f.engine.postModelRequest(f.event)).status,"recovered");
 assert.deepEqual(f.calls,["idle","compact","idle","test","resume"]);
});
test("PostModelRequest can be disabled independently and never bypasses a failed model gate",async t=>{
 const f=fixture(t);f.engine.config.postModelRequestHookEnabled=false;
 assert.equal((await f.engine.postModelRequest(f.event)).status,"disabled");assert.deepEqual(f.calls,[]);
 f.engine.config.postModelRequestHookEnabled=true;f.engine.config.stopHookEnabled=false;
 f.deps.goalTest=async()=>({passed:false,reason:"test_answer_incorrect"});
 assert.equal((await f.engine.postModelRequest(f.event)).status,"goal_test_failed");
 assert.deepEqual(f.calls,["compact"]);assert.equal(f.goal.status,"blocked");
});
test("a busy desktop queues the exact failed-request identity for later validation",async t=>{
 const f=fixture(t);fs.writeFileSync(path.join(f.root,"desktop.lock"),JSON.stringify({pid:process.pid}));
 assert.equal((await f.engine.postModelRequest(f.event)).status,"busy");
 assert.deepEqual(readJson(path.join(f.root,"pending",hash("source")+".json")),{id:"source",stop:true,turnId:"failed",requestFailed:true});
 assert.deepEqual(f.calls,[]);
});
test("a failed native compact is not mistaken for a new ordinary source interruption",async t=>{
 const f=fixture(t);f.snapshot.turns.unshift({id:"compact-failed",status:"failed",error:{message:"Error running remote compact task: "+trigger},items:[]});
 assert.equal((await f.engine.postModelRequest({...f.event,turn_id:"compact-failed"})).status,"no_match");assert.deepEqual(f.calls,[]);
});
