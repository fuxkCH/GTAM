const fs=require("node:fs"),path=require("node:path");
const {Recovery,readJson,writeJson}=require("../lib/recovery.cjs");
const {defaults}=require('./fixtures/recovery-config.cjs');
const failure={id:"failed",status:"failed",error:{message:defaults.triggerPatterns[0]},items:[]};
if(process.argv[2]==="worker"){
 const root=process.argv[3],entry=process.argv[4];
 const deps={read:async()=>readJson(path.join(root,"chat.json")),goal:()=>readJson(path.join(root,"goal.json")),wait:async()=>{},goalTest:async()=>({passed:true}),log:()=>{},
  compact:async()=>{
   fs.appendFileSync(path.join(root,"commands.txt"),"compact\n");process.send({event:"compact_started"});
   await new Promise(resolve=>process.once("message",resolve));
   writeJson(path.join(root,"chat.json"),{thread:{id:"source",status:{type:"idle"}},turns:[{id:"compacted",status:"completed",items:[{id:"compact-item",type:"contextCompaction"}]},failure]});
  },resume:async()=>{fs.appendFileSync(path.join(root,"commands.txt"),"resume\n");const goal=deps.goal();goal.status="active";writeJson(path.join(root,"goal.json"),goal);}};
 const engine=new Recovery({...defaults,enabled:true},root,deps);
 process.once("message",async()=>{try{const result=entry==="post"?await engine.postModelRequest({session_id:"source",turn_id:"failed",status:"failed",error:defaults.triggerPatterns[0]}):entry==="stop"?await engine.stop({session_id:"source",last_assistant_message:defaults.triggerPatterns[0]}):await engine.scanOne("source");process.send({event:"result",result},()=>process.exit(0));}catch(error){process.send({event:"error",message:error.message},()=>process.exit(1));}});
}else{
 const test=require("node:test"),assert=require("node:assert/strict"),os=require("node:os");
 const {fork}=require("node:child_process"),{once}=require("node:events");
 for(const entries of [["stop","scan"],["post","stop","scan"]])test(entries.join(" and ")+" in separate processes compact and resume one interruption only once",{timeout:10000},async t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),"compact-process-test-"));const children=[];
  t.after(async()=>{for(const child of children)if(child.exitCode===null&&child.signalCode===null){child.kill();await once(child,"exit");}fs.rmSync(root,{recursive:true,force:true});});
  writeJson(path.join(root,"chat.json"),{thread:{id:"source",status:{type:"idle"}},turns:[failure]});
  const goal={goal_id:"original",objective:"preserve",status:"blocked",token_budget:1000,tokens_used:91};writeJson(path.join(root,"goal.json"),goal);
  function worker(entry){const child=fork(__filename,["worker",root,entry],{windowsHide:true,stdio:["ignore","ignore","inherit","ipc"]});children.push(child);return child;}
  const workers=entries.map(worker);
  const observed=[];let finish,reject,owner,released=false;const finished=new Set(),complete=new Promise((resolve,fail)=>{finish=resolve;reject=fail;});
  for(const child of workers)child.on("message",message=>{
   observed.push(message);
   if(message.event==="error")reject(new Error(message.message));
   if(message.event==="compact_started")owner=child;
   if(message.event==="result")finished.add(child);
   if(owner&&!released&&[...finished].some(other=>other!==owner)){released=true;owner.send("finish");}
   if(finished.size===workers.length)finish();
  });
  for(const child of workers)child.send("start");await complete;
  assert.deepEqual(fs.readFileSync(path.join(root,"commands.txt"),"utf8").trim().split("\n"),["compact","resume"],JSON.stringify(observed));
  assert.ok(observed.some(item=>item.result?.status==="recovered"));assert.ok(observed.every(item=>item.event!=="error"));
  assert.deepEqual(readJson(path.join(root,"goal.json")),{...goal,status:"active"});
 });
}
