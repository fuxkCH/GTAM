const test=require("node:test"),assert=require("node:assert/strict");
const {observeCompact}=require("../lib/compact-observation.cjs");
const {defaults}=require("../lib/recovery.cjs");
const active=()=>({thread:{id:"source",status:{type:"active"}},turns:[{id:"compact",status:"inProgress",items:[]}]});
test("the configurable default observation is thirty seconds, without waiting for success",async()=>{
 assert.equal(defaults.compactObservationSeconds,30);
 const snapshot=active(),calls=[];
 const result=await observeCompact(async()=>snapshot,"source","failure",defaults,{onStarted:info=>calls.push(info.compactionTurnId),waitWindow:async ms=>calls.push(ms),wait:async(read,id,options)=>{assert.equal(options.timeoutMs,null);assert.equal(options.predicate(snapshot),false);return false;}});
 assert.equal(result.status,"healthy");assert.deepEqual(calls,["compact",30000]);assert.equal(result.snapshot.turns[0].status,"inProgress");
});
test("a different configured observation replaces the default and failure stops recovery",async()=>{
 const snapshot=active();
 const result=await observeCompact(async()=>snapshot,"source","failure",{...defaults,compactObservationSeconds:10},{waitWindow:async ms=>assert.equal(ms,10000),wait:async(read,id,options)=>{snapshot.turns[0].status="failed";snapshot.turns[0].error={message:"compact failed"};assert.equal(options.predicate(snapshot),true);return true;}});
 assert.equal(result.status,"compact_failed");
});
test("a sent menu command without an actual new compact turn is not treated as started",async()=>{
 const snapshot={thread:{id:"source",status:{type:"idle"}},turns:[{id:"failure",status:"failed",items:[]}]};let started=false;
 const result=await observeCompact(async()=>snapshot,"source","failure",defaults,{onStarted:()=>started=true,wait:async()=>false});
 assert.equal(result.status,"compact_unconfirmed");assert.equal(started,false);
});
test("a temporarily empty turn view waits for the actual compact start",async()=>{
 let snapshot={thread:{id:"source",status:{type:"active"}},turns:[]},startWaited=false;
 const result=await observeCompact(async()=>snapshot,"source","failure",defaults,{waitWindow:async()=>{},wait:async(read,id,options)=>{if(options.timeoutMs!==null){startWaited=true;snapshot=active();return true;}return false;}});
 assert.equal(startWaited,true);assert.equal(result.status,"healthy");
});
test("new user turns, an unrelated completed turn and source changes are rejected",async()=>{
 for(const change of [s=>s.turns[0].items=[{type:"userMessage"}],s=>s.turns[0].status="completed",s=>s.thread.id="other"]){
  const snapshot=active();change(snapshot);
  assert.notEqual((await observeCompact(async()=>snapshot,"source","failure",defaults,{wait:async()=>false})).status,"healthy");
 }
});
test("an early completed compact still observes the configured window and new work interrupts it",async()=>{
 const snapshot=active();snapshot.turns[0]={id:"compact",status:"completed",items:[{type:"contextCompaction"}]};
 const result=await observeCompact(async()=>snapshot,"source","failure",defaults,{waitWindow:async ms=>assert.equal(ms,30000),wait:async()=>{snapshot.turns[0]={id:"user-turn",status:"inProgress",items:[{type:"userMessage"}]};return true;}});
 assert.equal(result.status,"changed");
});
test("monitoring continues after thirty seconds while a slower independent answer is pending",async()=>{
 const snapshot=active();let elapsed,fail,settled=false;
 const result=observeCompact(async()=>snapshot,"source","failure",defaults,{onStarted:()=>({completion:new Promise(()=>{})}),waitWindow:()=>new Promise(resolve=>elapsed=resolve),wait:()=>new Promise(resolve=>fail=resolve)}).then(value=>{settled=true;return value;});
 await new Promise(resolve=>setImmediate(resolve));elapsed();await new Promise(resolve=>setImmediate(resolve));assert.equal(settled,false);
 snapshot.turns[0].status="failed";snapshot.turns[0].error={message:"failed after minimum window"};fail(true);
 assert.equal((await result).status,"compact_failed");
});
test("invalid observation values are rejected while custom positive seconds are accepted",t=>{
 const fs=require("node:fs"),os=require("node:os"),path=require("node:path");
 const root=fs.mkdtempSync(path.join(os.tmpdir(),"compact-observation-config-")),file=path.join(root,"config.json"),old=process.env.COMPACT_TRIGGER_CONFIG;
 t.after(()=>{old===undefined?delete process.env.COMPACT_TRIGGER_CONFIG:process.env.COMPACT_TRIGGER_CONFIG=old;fs.rmSync(root,{recursive:true,force:true});});
 process.env.COMPACT_TRIGGER_CONFIG=file;const {config}=require("../lib/runtime.cjs");
 for(const value of [0,-1,"30",null]){fs.writeFileSync(file,JSON.stringify({compactObservationSeconds:value}));assert.throws(config,/invalid_compact_observation_seconds/u);}
 fs.writeFileSync(file,JSON.stringify({compactObservationSeconds:45}));assert.equal(config().compactObservationSeconds,45);
});
