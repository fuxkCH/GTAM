const test=require("node:test"),assert=require("node:assert/strict"),path=require("node:path");
const {verifyDeletion,inspectTest,reconcileCreation,findCreationThreads}=require("../lib/test-ownership.cjs");
function fixture() {
 const directoryName="compact-model-test-12345678-abc",cwd=path.join(process.env.USERPROFILE,"Documents/Codex",directoryName);
 const context={sourceThreadId:"business",settingsHash:"settings",model:"model",reasoningEffort:"max",promptHash:require("node:crypto").createHash("sha256").update("prompt").digest("hex")};
 const receipt={threadId:"temporary",hostId:"local",projectlessOutputDirectory:path.join(cwd,"outputs"),directoryName};
 const proof={...context,threadId:"temporary",createdBy:"compact-on-trigger",creation:{...receipt,title:"Compact 插件临时模型测试"}};
 const snapshot={thread:{id:"temporary",title:proof.creation.title,cwd,model:"model",reasoningEffort:"max",status:{type:"idle"}},turns:[{id:"turn",status:"completed",items:[{type:"userMessage"}]}]};
 let inspections=0;const result={turnId:"turn",transcriptHash:"same"};
 const options={readTranscript:()=>[{type:"session_meta",payload:{id:"temporary",cwd}},{type:"response_item",payload:{type:"message",role:"user",content:[{text:"prompt"}]}}].map(row=>JSON.stringify(row)).join("\n"),verifyTranscript:()=>({transcriptHash:"same"}),inspect:()=>{inspections++;return {cwd,hasGoal:false,hasRelatedChats:false};}};
 return {context,receipt,proof,snapshot,result,options,app:{call:async()=>snapshot},get inspections(){return inspections;}};
}
test("only the exact registered ID, directory and completed fresh test can be deleted",async()=>{
 const f=fixture();assert.equal(await verifyDeletion(f.app,f.receipt,f.proof,f.context,f.result,f.options),undefined);assert.equal(f.inspections,2);
});
test("a title or directory prefix alone is never an ownership credential",async()=>{
 for(const change of [f=>f.proof=undefined,f=>f.receipt.threadId="business",f=>f.proof.threadId="other",f=>f.proof.sourceThreadId="other-source",f=>f.receipt.projectlessOutputDirectory=path.join(path.dirname(f.receipt.projectlessOutputDirectory),"other","outputs")]) {
  const f=fixture();change(f);assert.ok(await verifyDeletion(f.app,f.receipt,f.proof,f.context,f.result,f.options));
 }
});
test("new messages, changed IDs or titles, running tests, goals and related chats prohibit deletion",async()=>{
 for(const change of [f=>f.snapshot.thread.id="other",f=>f.snapshot.thread.title="用户业务聊天",f=>f.snapshot.thread.status.type="active",f=>f.snapshot.turns.push({id:"new"}),f=>f.snapshot.turns[0].id="new-turn",f=>f.options.inspect=()=>({hasGoal:true}),f=>f.options.inspect=()=>({hasRelatedChats:true}),f=>f.options.verifyTranscript=()=>({reason:"test_used_tools"}),f=>f.options.verifyTranscript=()=>({transcriptHash:"changed"})]) {
  const f=fixture();change(f);assert.ok(await verifyDeletion(f.app,f.receipt,f.proof,f.context,f.result,f.options));
 }
});
test("a Goal created during the final ownership check also prevents deletion",async()=>{
 const f=fixture();let reads=0;f.options.inspect=()=>({cwd:f.snapshot.thread.cwd,hasRelatedChats:false,hasGoal:++reads>1});
 assert.equal(await verifyDeletion(f.app,f.receipt,f.proof,f.context,f.result,f.options),"test_chat_has_goal");
});
test("the real app delegation receipt must match the source ID and escaped test prompt",async()=>{
 const f=fixture();
 const receipt=source=>JSON.stringify({type:"response_item",payload:{type:"function_call_output",name:"create_thread",namespace:"codex_app",output:'<codex_delegation>\n  <source_thread_id>'+source+'</source_thread_id>\n  <input>prompt</input>\n</codex_delegation>'}});
 const old=f.options.readTranscript;f.options.readTranscript=()=>old()+"\n"+receipt("business");
 assert.equal(await verifyDeletion(f.app,f.receipt,f.proof,f.context,f.result,f.options),undefined);
 f.options.readTranscript=()=>old()+"\n"+receipt("another-business");
 assert.equal(await verifyDeletion(f.app,f.receipt,f.proof,f.context,f.result,f.options),"test_source_receipt_mismatch");
});
test("extra user input before model reasoning also prohibits deletion",async()=>{
 const f=fixture(),raw=f.options.readTranscript()+"\n"+JSON.stringify({type:"response_item",payload:{type:"function_call_output",name:"create_thread",namespace:"codex_app",output:"<codex_delegation>\n  <source_thread_id>business</source_thread_id>\n  <input>prompt</input>\n</codex_delegation>"}});
 f.options.readTranscript=()=>raw+"\n"+JSON.stringify({type:"response_item",payload:{type:"message",role:"user",content:[{text:"keep this chat"}]}});
 assert.equal(await verifyDeletion(f.app,f.receipt,f.proof,f.context,f.result,f.options),"test_chat_has_user_input");
 f.options.readTranscript=()=>raw+"\n"+JSON.stringify({type:"event_msg",payload:{type:"user_message",message:"keep this chat"}});
 assert.equal(await verifyDeletion(f.app,f.receipt,f.proof,f.context,f.result,f.options),"test_chat_has_user_input");
});
test("a scanner-created test uses its registered caller as receipt owner and keeps the recovery target separate",async()=>{
 const f=fixture();f.context.callerThreadId="scanner";f.proof.callerThreadId="scanner";
 const old=f.options.readTranscript;
 const receipt=source=>JSON.stringify({type:"response_item",payload:{type:"function_call_output",name:"create_thread",namespace:"codex_app",output:'<codex_delegation>\n  <source_thread_id>'+source+'</source_thread_id>\n  <input>prompt</input>\n</codex_delegation>'}});
 f.options.readTranscript=()=>old()+"\n"+receipt("scanner");
 assert.equal(await verifyDeletion(f.app,f.receipt,f.proof,f.context,f.result,f.options),undefined);
 f.options.readTranscript=()=>old()+"\n"+receipt("business");
 assert.equal(await verifyDeletion(f.app,f.receipt,f.proof,f.context,f.result,f.options),"test_source_receipt_mismatch");
 f.proof.callerThreadId="business";
 assert.equal(await verifyDeletion(f.app,f.receipt,f.proof,f.context,f.result,f.options),"test_creation_context_mismatch");
});
test("the actual local ownership inspector reads goals and related chats without changing them",t=>{
 const fs=require("node:fs"),os=require("node:os"),{DatabaseSync}=require("node:sqlite");
 const root=fs.mkdtempSync(path.join(os.tmpdir(),"compact-owner-index-"));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 const state=new DatabaseSync(path.join(root,"state_5.sqlite"));state.exec("CREATE TABLE threads(id TEXT,cwd TEXT,attached_thread_parent_id TEXT,source TEXT,thread_source TEXT)");state.prepare("INSERT INTO threads(id,cwd) VALUES (?,?)").run("temporary","test-cwd");state.close();
 const goals=new DatabaseSync(path.join(root,"goals_1.sqlite"));goals.exec("CREATE TABLE thread_goals(goal_id TEXT,thread_id TEXT)");goals.close();
 assert.deepEqual(inspectTest("temporary",root),{exists:true,cwd:"test-cwd",hasGoal:false,hasRelatedChats:false});
 assert.deepEqual(inspectTest("missing",root),{exists:false,cwd:undefined,hasGoal:false,hasRelatedChats:false});
 const addState=new DatabaseSync(path.join(root,"state_5.sqlite"));addState.prepare("INSERT INTO threads(id,attached_thread_parent_id) VALUES (?,?)").run("keep-related","temporary");addState.close();
 const addGoal=new DatabaseSync(path.join(root,"goals_1.sqlite"));addGoal.prepare("INSERT INTO thread_goals VALUES (?,?)").run("keep-goal","temporary");addGoal.close();
 const result=inspectTest("temporary",root);assert.equal(result.hasGoal,true);assert.equal(result.hasRelatedChats,true);
 const verify=new DatabaseSync(path.join(root,"state_5.sqlite"),{readOnly:true});assert.equal(verify.prepare("SELECT count(*) n FROM threads").get().n,2);verify.close();
});
function pendingCreationFixture(){
 const f=fixture(),intent={...f.context,callerThreadId:'business',type:'creation_intent',createdBy:'compact-on-trigger',creationId:'12345678-abcd-4000-8000-123456789abc',requestKey:'exact-attempt',directoryName:f.receipt.directoryName,title:f.proof.creation.title,at:'2026-12-07T01:00:00Z'};
 const raw=[{type:'session_meta',payload:{id:'temporary',cwd:f.snapshot.thread.cwd}},{type:'response_item',payload:{type:'function_call_output',name:'create_thread',namespace:'codex_app',output:'<codex_delegation>\n  <source_thread_id>business</source_thread_id>\n  <input>prompt</input>\n</codex_delegation>'}},{type:'turn_context',payload:{turn_id:'turn',model:'model',effort:'max'}}];
 f.snapshot.thread.status.type='active';f.snapshot.turns[0].status='inProgress';const options={find:()=>['temporary'],inspect:f.options.inspect,readTranscript:()=>raw.map(row=>JSON.stringify(row)).join('\n')};return {...f,intent,raw,options};
}
test('a missing creation response can be reconciled only by exact intent, index and native delegation',async()=>{
 const f=pendingCreationFixture(),result=await reconcileCreation(f.app,f.intent,f.options);assert.equal(result.receipt.threadId,'temporary');assert.equal(result.receipt.creationId,f.intent.creationId);assert.equal(result.receipt.directoryName,f.intent.directoryName);assert.match(result.receiptHash,/^[a-f0-9]{64}$/u);assert.equal(f.snapshot.thread.status.type,'active');
});
test('missing, ambiguous, changed or user-owned creation candidates cannot be guessed into ownership',async()=>{
 const missing=pendingCreationFixture();missing.options.find=()=>[];assert.equal(await reconcileCreation(missing.app,missing.intent,missing.options),undefined);
 for(const scenario of ['ambiguous','intent','source','prompt','receipt','late-receipt','session','model','user','goal','related','snapshot']){
  const f=pendingCreationFixture();if(scenario==='ambiguous')f.options.find=()=>['temporary','another'];if(scenario==='intent')f.intent.creationId='different';if(scenario==='source')f.raw[1].payload.output=f.raw[1].payload.output.replace('business','other');if(scenario==='prompt')f.raw[1].payload.output=f.raw[1].payload.output.replace('prompt','changed');if(scenario==='receipt')f.raw.splice(1,1);if(scenario==='late-receipt')f.raw.splice(1,0,{type:'response_item',payload:{type:'reasoning'}});if(scenario==='session')f.raw[0].payload.id='other';if(scenario==='model')f.raw[2].payload.effort='low';if(scenario==='user')f.raw.push({type:'event_msg',payload:{type:'user_message',message:'Keep this chat'}});if(scenario==='goal')f.options.inspect=()=>({cwd:f.snapshot.thread.cwd,hasGoal:true});if(scenario==='related')f.options.inspect=()=>({cwd:f.snapshot.thread.cwd,hasRelatedChats:true});if(scenario==='snapshot')f.snapshot.thread.id='other';await assert.rejects(reconcileCreation(f.app,f.intent,f.options),/test_creation_/u,scenario);
 }
});
test('the exact creation directory lookup excludes prefixes and archived objects without changing SQLite',t=>{
 const fs=require('node:fs'),os=require('node:os'),{DatabaseSync}=require('node:sqlite'),root=fs.mkdtempSync(path.join(os.tmpdir(),'gtam-creation-index-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));const db=new DatabaseSync(path.join(root,'state_5.sqlite'));
 db.exec('CREATE TABLE threads (id TEXT,cwd TEXT,archived INTEGER)');const cwd=fixture().snapshot.thread.cwd,add=db.prepare('INSERT INTO threads VALUES (?,?,?)');add.run('exact',cwd.replace(/\\/gu,'/'),0);add.run('prefix',cwd+'-different',0);add.run('archived',cwd,1);db.close();const before=fs.readFileSync(path.join(root,'state_5.sqlite'));assert.deepEqual(findCreationThreads(cwd,root),['exact']);assert.deepEqual(fs.readFileSync(path.join(root,'state_5.sqlite')),before);
});
