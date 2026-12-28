const test=require("node:test");
const assert=require("node:assert/strict");
const {buildPrompt,checkAnswer,runGoalTest,cleanupOutput,readTestTranscript,verifyTestTranscript}=require("../lib/goal-test.cjs");
const target={thread:{id:"business",model:"gpt-6.1-sol",reasoningEffort:"max"}};
const settings={question:"Independent counting question",expectedAnswer:"21",timeoutSeconds:30};
test("expected answer never appears in the independent test prompt",()=>{
 const prompt=buildPrompt(settings);assert.ok(prompt.includes(settings.question));assert.ok(!prompt.includes("21"));assert.ok(prompt.includes("不得调用任何工具"));
});
test("only a single explicit final answer is accepted",()=>{
 assert.equal(checkAnswer("推理中讨论了 20、21 和 22。\n最终答案：21", "21"),true);
 for(const reply of ["最终答案：121","我认为是21或22","推理包含21\n最终答案：22","最终答案：21\n最终答案：22"])assert.equal(checkAnswer(reply,"21"),false);
 assert.equal(checkAnswer("最终答案：21颗。","21"),true);
 assert.equal(checkAnswer("最终答案：可行","可行"),true);
});
test("owned empty output and work directories are removed, unexpected files are preserved",t=>{
 const fs=require("node:fs"),path=require("node:path"),os=require("node:os");
 const root=fs.mkdtempSync(path.join(os.tmpdir(),"compact-output-test-"));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 const parent=path.join(root,"compact-model-test-owned"),output=path.join(parent,"outputs"),work=path.join(parent,"work");
 fs.mkdirSync(output,{recursive:true});fs.mkdirSync(work);
 cleanupOutput(output,root);assert.equal(fs.existsSync(parent),false);
 fs.mkdirSync(output,{recursive:true});fs.mkdirSync(work);fs.writeFileSync(path.join(work,"keep.txt"),"preserve");
 assert.equal(cleanupOutput(output,root),"test_output_not_empty");assert.equal(fs.readFileSync(path.join(work,"keep.txt"),"utf8"),"preserve");
});
function fixture(reply="最终答案：21") {
 const calls=[];const temp={thread:{id:"temporary",model:target.thread.model,reasoningEffort:"max",status:{type:"idle"}},turns:[{id:"test-turn",status:"completed",items:[{type:"userMessage"},{type:"agentMessage",phase:"final",text:reply}]}]};
 const raw=[{type:"session_meta",payload:{id:"temporary"}},{type:"turn_context",payload:{turn_id:"test-turn",model:target.thread.model,effort:"max"}},{type:"event_msg",payload:{type:"task_started",turn_id:"test-turn"}},{type:"response_item",payload:{type:"message",role:"assistant",phase:"final",content:[{type:"output_text",text:reply}]}},{type:"event_msg",payload:{type:"task_complete",turn_id:"test-turn"}}];
 const app={async call(name,args){calls.push({name,args});if(name==="create_thread"){temp.thread.cwd=require("node:path").join(process.env.USERPROFILE,"Documents/Codex",args.target.directoryName);temp.thread.title=args.title;raw[0].payload.cwd=temp.thread.cwd;raw.splice(2,0,{type:"response_item",payload:{type:"message",role:"user",content:[{type:"input_text",text:args.prompt}]}});return {threadId:"temporary",hostId:"local",projectlessOutputDirectory:require("node:path").join(temp.thread.cwd,"outputs")};}if(name==="read_thread")return structuredClone(temp);if(name==="delete_thread")return {threadId:args.threadId,deleted:true};if(name==="wait_threads")throw new Error("caller_turn_already_finished");return {};}};
 return {app,temp,calls,raw,options:{deleteTest:request=>app.call("delete_thread",{threadId:request.test.threadId,source:"codex",hostId:request.test.hostId}),readTranscript:()=>raw.map(row=>JSON.stringify(row)).join("\n"),record:event=>calls.push({name:"record",args:structuredClone(event)}),loadRecord:()=>undefined,inspectTest:()=>({cwd:temp.thread.cwd,hasGoal:false,hasRelatedChats:false})}};
}
function nativeCleanup(f,{beforeSend=()=>{},reply={},keepIndex=false,sendError,closeError,find}={}){
 const {deleteOwnedTest}=require('../lib/test-chat-cleanup.cjs');
 const owner={serverPid:100,gatewayPid:99,nonce:'owner',socketPath:'isolated.sock',executable:'isolated.exe'};
 const state={exists:true,hasGoal:false,closed:0,sent:0};
 f.options.deleteTest=request=>deleteOwnedTest(f.app,'isolated-home',request,{
  timeoutMs:1000,find:find||(async()=>owner),readTranscript:f.options.readTranscript,
  inspect:()=>({exists:state.exists,cwd:state.exists?f.temp.thread.cwd:undefined,hasGoal:state.hasGoal,hasRelatedChats:false}),
  connect:async()=>({request:async(method,args,options)=>{
   assert.equal(method,'thread/delete');assert.deepEqual(args,{threadId:'temporary'});
   await beforeSend(state);await options.beforeSend();state.sent++;
   assert.equal(f.calls.some(call=>call.name==='record'&&call.args.type==='test'&&call.args.result.sealed),true);
   if(sendError)throw new Error(sendError);
   state.exists=keepIndex;return reply;
  },close:async()=>{state.closed++;if(closeError)throw new Error(closeError);}})
 });
 return state;
}
test('native cleanup deletes a completed pass or wrong answer after its durable audit',async()=>{
 for(const answer of ['21','29']){
  const f=fixture('最终答案：'+answer),state=nativeCleanup(f);
  const result=await runGoalTest(f.app,target,settings,f.options);
  assert.equal(result.passed,answer==='21');assert.equal(result.deleted,true);assert.equal(result.cleanupPending,false);
  assert.equal(state.exists,false);assert.equal(state.sent,1);assert.equal(state.closed,1);
  assert.equal(f.calls.some(call=>call.name==='delete_thread'),false);
 }
});
for(const change of ['goal','user','owner'])test('native cleanup rechecks '+change+' changes at its send boundary',async()=>{
 const f=fixture();let reads=0;
 const state=nativeCleanup(f,{
  ...(change==='owner'?{find:async()=>({nonce:++reads===1?'original':'replacement'})}:{}),
  beforeSend:current=>{
   if(change==='goal')current.hasGoal=true;
   if(change==='user')f.raw.push({type:'event_msg',payload:{type:'user_message',message:'Keep my work'}});
  }
 });
 const result=await runGoalTest(f.app,target,settings,f.options);
 assert.equal(result.passed,true);assert.equal(result.deleted,undefined);assert.equal(result.cleanupPending,true);
 assert.equal(result.cleanupError,{goal:'test_chat_has_goal',user:'test_chat_has_user_input',owner:'control_owner_changed'}[change]);
 assert.equal(state.sent,0);assert.equal(state.exists,true);assert.equal(state.closed,1);
});
test('native cleanup preserves a finished test when the control owner is unavailable',async()=>{
 const f=fixture(),state=nativeCleanup(f,{find:async()=>{throw new Error('control_owner_unavailable');}});
 const result=await runGoalTest(f.app,target,settings,f.options);
 assert.equal(result.passed,true);assert.equal(result.cleanupPending,true);assert.equal(result.cleanupError,'control_owner_unavailable');
 assert.equal(state.exists,true);assert.equal(state.sent,0);assert.equal(state.closed,0);
});
test('a proxy close failure preserves a confirmed deletion and the primary send failure',async()=>{
 for(const sendError of [undefined,'control_connection_closed']){
  const f=fixture(),state=nativeCleanup(f,{sendError,closeError:'control_proxy_exit_unconfirmed'});
  const result=await runGoalTest(f.app,target,settings,f.options);
  assert.equal(result.passed,true);assert.equal(state.closed,1);
  assert.equal(result.deleted,sendError?undefined:true);assert.equal(result.cleanupPending,!!sendError);
  assert.equal(result.cleanupError,sendError||'control_proxy_exit_unconfirmed');
  assert.equal(f.calls.at(-1).args.deleted,!sendError);
 }
});
for(const scenario of [
 {name:'remaining index row',keepIndex:true,reason:'test_delete_unconfirmed'},
 {name:'missing response',reply:null,reason:'test_delete_unconfirmed'},
 {name:'lost response',sendError:'control_connection_closed',reason:'control_connection_closed'}
])test('native cleanup records an unconfirmed deletion for '+scenario.name,async()=>{
 const f=fixture(),state=nativeCleanup(f,scenario);
 const result=await runGoalTest(f.app,target,settings,f.options);
 assert.equal(result.passed,true);assert.equal(result.deleted,undefined);assert.equal(result.cleanupPending,true);assert.equal(result.cleanupError,scenario.reason);
 assert.equal(state.sent,1);assert.equal(state.closed,1);assert.equal(f.calls.at(-1).args.deleted,false);
});
test("a fresh test saves its result before deleting the temporary chat",async()=>{
 const f=fixture();const result=await runGoalTest(f.app,target,settings,f.options);
 assert.equal(result.passed,true);assert.equal(result.answer,"21");
 assert.match(result.transcriptHash,/^[a-f0-9]{64}$/u);
 const requested=f.calls.find(call=>call.name==='create_thread');assert.equal(requested.args.model,target.thread.model);assert.equal(requested.args.thinking,"max");
 assert.equal(requested.args.target.type,"projectless");assert.ok(!requested.args.prompt.includes("21"));
 const saved=f.calls.findIndex(call=>call.name==="record"&&call.args.type==="test"),deleted=f.calls.findIndex(call=>call.name==="delete_thread");
 assert.ok(saved>=0&&saved<deleted);assert.equal(f.calls[deleted].args.threadId,"temporary");assert.equal(result.deleted,true);
 assert.equal(f.calls.at(-1).args.type,"cleanup");assert.equal(f.calls.at(-1).args.deleted,true);
});
test("an owned temporary test is marked read before cleanup without touching the source chat",async()=>{
 const f=fixture(),events=[];f.options.markReadTest=async request=>{events.push({type:"read",...request});f.calls.push({name:"set_thread_read_state",args:request});assert.equal(request.threadId,"temporary");assert.notEqual(request.threadId,target.thread.id);};
 const result=await runGoalTest(f.app,target,settings,f.options);
 assert.equal(result.passed,true);assert.equal(events.length,1);
 const saved=f.calls.findIndex(call=>call.name==="record"&&call.args.type==="test"),read=f.calls.findIndex(call=>call.name==="set_thread_read_state"),deleted=f.calls.findIndex(call=>call.name==="delete_thread");
 assert.ok(saved>=0&&saved<read&&read<deleted);
});
test("wrong answer, tools, model mismatch and a failed turn all prohibit recovery",async()=>{
 for(const scenario of ["answer","tool","model","failed"]){
  const f=fixture(scenario==="answer"?"最终答案：22":"最终答案：21");
  if(scenario==="tool")f.temp.turns[0].items.unshift({type:"webSearch"});
  if(scenario==="model")f.temp.thread.model="different-model";
  if(scenario==="failed")f.temp.turns[0].status="failed";
  const result=await runGoalTest(f.app,target,settings,f.options);assert.equal(result.passed,false,scenario);
  assert.equal(f.calls.at(-1).args.deleted,scenario==="answer");
 }
});
test('empty or failed independent responses are distinct from interrupted and malformed answers',async()=>{
 for(const [status,text,reason] of [['failed','','test_no_reply'],['completed','   ','test_no_reply'],['interrupted','','test_turn_failed'],['completed','unstructured','test_answer_format_invalid']]){
  const f=fixture(text),turn=f.temp.turns[0];
  turn.status=status;
  if(status==='failed'){
   f.temp.thread.status.type='systemError';
   turn.error={message:'unexpected status 503 Service Unavailable'};
   turn.items.pop();
  }
  const result=await runGoalTest(f.app,target,settings,f.options);
  assert.equal(result.reason,reason,status);
  assert.equal(result.passed,false);
  assert.equal(result.lifecycle,'completed');
  assert.equal(result.cleanupError,reason);
  assert.equal(f.calls.some(call=>call.name==='delete_thread'),false);
 }
});
test("a scanning chat records its own caller ID before deleting a different target's test",async()=>{
 const f=fixture(),original=f.app.call;f.app.callerId="scanner";
 f.app.call=async(name,args)=>{
  const result=await original(name,args);
  if(name==="create_thread")f.raw[2]={type:"response_item",payload:{type:"function_call_output",name:"create_thread",namespace:"codex_app",output:'<codex_delegation>\n  <source_thread_id>scanner</source_thread_id>\n  <input>'+args.prompt+'</input>\n</codex_delegation>'}};
  return result;
 };
 const result=await runGoalTest(f.app,target,settings,f.options);
 assert.equal(result.passed,true);assert.equal(result.deleted,true);
 const created=f.calls.find(call=>call.name==="record"&&call.args.type==="created").args;
 assert.equal(created.callerThreadId,"scanner");assert.equal(created.sourceThreadId,"business");
});
test("the app creation receipt is allowed only as the initial item, never as a model tool call",async()=>{
 const receipt={type:"functionCallOutput",name:"create_thread",namespace:"codex_app"};
 const initial=fixture();initial.temp.turns[0].items.unshift(receipt);
 assert.equal((await runGoalTest(initial.app,target,settings,initial.options)).passed,true);
 const invoked=fixture();invoked.temp.turns[0].items.push(receipt);
 assert.equal((await runGoalTest(invoked.app,target,settings,invoked.options)).passed,false);
});
test("a tool call omitted by the app summary still prohibits recovery",async()=>{
 const f=fixture();f.raw.splice(2,0,{type:"response_item",payload:{type:"custom_tool_call",name:"exec",input:"await tools.get_goal({})"}});
 const result=await runGoalTest(f.app,target,settings,f.options);
 assert.equal(result.passed,false);assert.equal(result.reason,"test_used_tools");
 assert.equal(f.calls.at(-1).args.deleted,false);
});
test("valid right and wrong answers are distinct from invalid raw evidence or missing answer format",async()=>{
 for(const [scenario,outcome,validity] of [['right','pass','valid'],['wrong','fail','valid'],['wrong-hidden-tool','invalid','invalid'],['wrong-no-transcript','invalid','invalid'],['missing-format','invalid','invalid']]){
  const f=fixture(scenario==='right'?'最终答案：21':scenario==='missing-format'?'我的推理结果为22':'最终答案：22');
  if(scenario==='wrong-hidden-tool')f.raw.splice(2,0,{type:'response_item',payload:{type:'function_call',name:'hidden_tool'}});
  if(scenario==='wrong-no-transcript')f.options.readTranscript=()=>{throw new Error('unavailable');};
  const result=await runGoalTest(f.app,target,settings,f.options);assert.equal(result.outcome,outcome,scenario);assert.equal(result.validity,validity,scenario);assert.equal(result.passed,outcome==='pass',scenario);
  const saved=f.calls.findLast(call=>call.name==='record'&&call.args.type==='test').args.result;assert.equal(saved.outcome,result.outcome);assert.equal(saved.validity,result.validity);assert.equal(saved.passed,result.passed);
  if(validity==='valid')assert.match(result.transcriptHash,/^[a-f0-9]{64}$/u);
 }
});
test("a failed required audit cannot leave a pass or valid verdict in the returned result",async()=>{
 const f=fixture();const result=await runGoalTest(f.app,target,settings,{...f.options,record:event=>{if(event.type==='test')throw new Error('disk_full');return f.options.record(event);}});assert.equal(result.outcome,'invalid');assert.equal(result.validity,'invalid');assert.equal(result.passed,false);assert.equal(result.reason,'test_record_failed');assert.equal(result.sealed,false);assert.equal(result.proofHash,null);
});
test("raw answer, raw model settings and exact source ownership are validated before a reusable conclusion",async()=>{
 for(const scenario of ['raw-answer','raw-model','raw-effort','raw-context-missing','raw-final-missing','source-prompt','source-receipt','new-user-content','index-goal']){
  const f=fixture(),create=f.app.call;f.app.call=async(name,args)=>{const value=await create(name,args);if(name==='create_thread'){
   if(scenario==='raw-answer')f.raw.find(row=>row.payload?.role==='assistant').payload.content[0].text='最终答案：22';
   if(scenario==='raw-model')f.raw.find(row=>row.type==='turn_context').payload.model='other-model';
   if(scenario==='raw-effort')f.raw.find(row=>row.type==='turn_context').payload.effort='low';
   if(scenario==='raw-context-missing')f.raw.splice(f.raw.findIndex(row=>row.type==='turn_context'),1);
   if(scenario==='raw-final-missing')f.raw.find(row=>row.payload?.role==='assistant').payload.content=[];
   if(scenario==='source-prompt')f.raw[2].payload.content[0].text='A different question';
   if(scenario==='source-receipt')f.temp.thread.id='different-test';
   if(scenario==='new-user-content')f.raw.splice(3,0,{type:'response_item',payload:{type:'message',role:'user',content:[{type:'input_text',text:'User took ownership'}]}});
  }return value;};
  if(scenario==='index-goal')f.options.inspectTest=()=>({cwd:f.temp.thread.cwd,hasGoal:true,hasRelatedChats:false});
  const result=await runGoalTest(f.app,target,settings,f.options);assert.equal(result.outcome,'invalid',scenario);assert.equal(result.passed,false,scenario);assert.equal(f.calls.some(call=>call.name==='delete_thread'),false,scenario);
  const saved=f.calls.findLast(call=>call.name==='record'&&call.args.type==='test').args.result;assert.equal(saved.outcome,'invalid',scenario);
 }
});
test("raw verification requires one complete fresh turn and an early infrastructure receipt",()=>{
 const valid=fixture();valid.raw.splice(2,0,{type:"response_item",payload:{type:"function_call_output",name:"create_thread",namespace:"codex_app"}},{type:"response_item",payload:{type:"configuration_update"}});
 assert.ok(verifyTestTranscript(valid.options.readTranscript(),"temporary","test-turn").transcriptHash);
 for(const scenario of ["session","incomplete","extra-turn","unknown-tool","late-receipt","compacted"]){
  const f=fixture();
  if(scenario==="session")f.raw[0].payload.id="another-chat";
  if(scenario==="incomplete")f.raw.pop();
  if(scenario==="extra-turn")f.raw.push({type:"event_msg",payload:{type:"task_started",turn_id:"another-turn"}});
  if(scenario==="unknown-tool")f.raw.splice(2,0,{type:"response_item",payload:{type:"future_tool_call"}});
  if(scenario==="late-receipt")f.raw.splice(-1,0,{type:"response_item",payload:{type:"function_call_output",name:"create_thread",namespace:"codex_app"}});
  if(scenario==="compacted")f.raw.push({type:"compacted",payload:{}});
  assert.ok(verifyTestTranscript(f.options.readTranscript(),"temporary","test-turn").reason,scenario);
 }
 assert.equal(verifyTestTranscript("{broken", "temporary","test-turn").reason,"test_transcript_invalid");
});
test("an unavailable raw transcript fails closed and its temporary chat is retained",async()=>{
 const f=fixture();const result=await runGoalTest(f.app,target,settings,{...f.options,readTranscript:()=>{throw new Error("missing");}});
 assert.equal(result.passed,false);assert.equal(result.reason,"test_transcript_unavailable");assert.equal(f.calls.at(-1).args.deleted,false);
});
test("native developer tool declarations before reasoning are infrastructure rather than tool use",async()=>{
 const f=fixture();f.raw.splice(1,0,{type:"response_item",payload:{type:"additional_tools",role:"developer",tools:[]}});
 const result=await runGoalTest(f.app,target,settings,f.options);assert.equal(result.passed,true);assert.equal(result.deleted,true);
});
test("late or non-developer declarations and actual calls still prohibit recovery",async()=>{
 for(const scenario of ["late","user","assistant","missing-role","actual-call"]){
  const f=fixture(),item={type:"response_item",payload:{type:"additional_tools",role:"developer",tools:[]}};
  if(scenario==="user"||scenario==="assistant")item.payload.role=scenario;
  if(scenario==="missing-role")delete item.payload.role;
  f.raw.splice(scenario==="late"?-1:1,0,item);
  if(scenario==="actual-call")f.raw.splice(-1,0,{type:"response_item",payload:{type:"function_call",name:"exec"}});
  const result=await runGoalTest(f.app,target,settings,f.options);assert.equal(result.passed,false,scenario);assert.equal(result.reason,"test_used_tools",scenario);assert.equal(result.deleted,undefined,scenario);
 }
});
test("a failed local record prevents deletion and Goal recovery",async()=>{
 const f=fixture();const result=await runGoalTest(f.app,target,settings,{...f.options,record:()=>{throw new Error("disk_full");}});
 assert.equal(result.passed,false);assert.equal(result.reason,"test_record_failed");assert.ok(!f.calls.some(call=>["delete_thread","set_thread_archived"].includes(call.name)));
});
test("an unconfirmed deletion retains the exact test without an archive fallback",async()=>{
 const f=fixture(),original=f.app.call;
 f.app.call=async(name,args)=>name==="delete_thread"?{threadId:"temporary",deleted:false}:original(name,args);
 const result=await runGoalTest(f.app,target,settings,f.options);
 assert.equal(result.passed,true);assert.equal(result.cleanupError,"test_delete_unconfirmed");assert.equal(result.cleanupPending,true);assert.ok(!f.calls.some(call=>call.name==="set_thread_archived"));assert.equal(f.calls.at(-1).args.deleted,false);
});
test("an unavailable cleanup adapter preserves the exact test and its audit",async()=>{
 const f=fixture();delete f.options.deleteTest;const result=await runGoalTest(f.app,target,settings,f.options);
 assert.equal(result.passed,true);assert.equal(result.sealed,true);assert.equal(result.deleted,undefined);assert.equal(result.cleanupPending,true);assert.equal(result.cleanupError,'test_conditional_delete_unavailable');assert.equal(f.calls.some(call=>['delete_thread','set_thread_archived'].includes(call.name)),false);assert.equal(f.calls.at(-1).args.threadId,'temporary');assert.equal(f.calls.at(-1).args.deleted,false);
});
test("the cleanup adapter receives the sealed content and can refuse changed user content",async()=>{
 const f=fixture();let requests=0;f.options.deleteTest=async request=>{
  requests++;const audited=f.calls.findLast(call=>call.name==='record'&&call.args.type==='test').args.result;assert.equal(request.expected.transcriptHash,audited.transcriptHash);assert.equal(request.expected.turnId,'test-turn');assert.equal(request.expected.proofHash,audited.proofHash);assert.equal(request.expected.requireNoGoal,true);assert.equal(request.expected.requireNoRelatedChats,true);assert.equal(request.creation.creation.threadId,'temporary');
  f.raw.push({type:'response_item',payload:{type:'message',role:'user',content:[{type:'input_text',text:'User now owns this test'}]}});return {deleted:false,threadId:'temporary',reason:'test_content_changed'};
 };
 const result=await runGoalTest(f.app,target,settings,f.options);assert.equal(requests,1);assert.equal(result.passed,true);assert.equal(result.cleanupPending,true);assert.equal(result.cleanupError,'test_content_changed');assert.equal(f.calls.some(call=>['delete_thread','set_thread_archived'].includes(call.name)),false);assert.equal(f.raw.at(-1).payload.content[0].text,'User now owns this test');
});
test("a business chat can never be deleted as a temporary test",async()=>{
 const f=fixture(),original=f.app.call;
 f.app.call=async(name,args)=>name==="create_thread"?{threadId:target.thread.id,projectlessOutputDirectory:"outside-the-test-root"}:original(name,args);
 const result=await runGoalTest(f.app,target,settings,f.options);
 assert.equal(result.passed,false);assert.equal(result.reason,"test_chat_not_owned");assert.ok(!f.calls.some(call=>["delete_thread","set_thread_archived"].includes(call.name)));
});
test("a deleted legacy result without a sealed credential cannot authorize recovery",async()=>{
 const f=fixture();const saved={passed:true,threadId:"temporary",model:target.thread.model,reasoningEffort:"max",answer:"21",transcriptHash:"verified"};
 const existing={threadId:"temporary",directoryName:"compact-model-test-12345678-abc",projectlessOutputDirectory:require("node:path").join(process.env.USERPROFILE,"Documents/Codex/compact-model-test-12345678-abc/outputs")};
 const result=await runGoalTest(f.app,target,settings,{...f.options,existing,loadRecord:(id,context)=>({result:saved,deleted:true,creation:{...context,callerThreadId:target.thread.id,threadId:id,createdBy:"compact-on-trigger",creation:{...existing,title:"Compact 插件临时模型测试"}}})});
 assert.equal(result.outcome,'invalid');assert.equal(result.passed,false);assert.equal(result.reason,'test_result_unsealed');assert.ok(!f.calls.some(call=>["create_thread","read_thread","delete_thread"].includes(call.name)));
});
test("only one audited sealed conclusion is returned and valid cache survives a different scanner caller",async()=>{
 const f=fixture(),result=await runGoalTest(f.app,target,settings,f.options),created=f.calls.find(call=>call.name==='record'&&call.args.type==='created').args,saved=f.calls.find(call=>call.name==='record'&&call.args.type==='test').args.result;
 assert.equal(result.sealed,true);assert.equal(result.validationVersion,1);assert.match(result.proofHash,/^[a-f0-9]{64}$/u);assert.equal(saved.proofHash,result.proofHash);
 const replay=fixture();replay.app.callerId='another-scanner';replay.app.call=async()=>{throw new Error('a deleted sealed test requires no new model or chat actions');};
 const reused=await runGoalTest(replay.app,target,settings,{...replay.options,existing:created.creation,loadRecord:()=>({creation:created,result:saved,deleted:true})});assert.equal(reused.passed,true);assert.equal(reused.sealed,true);assert.equal(reused.proofHash,result.proofHash);
 const changed=await runGoalTest(replay.app,target,settings,{...replay.options,existing:created.creation,loadRecord:()=>({creation:created,result:{...saved,answer:'22'},deleted:true})});assert.equal(changed.passed,false);assert.equal(changed.outcome,'invalid');
});
test("a sealed cache must match the latest durable audit and current source settings",async t=>{
 const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),{appendRecord,findRecord}=require('../lib/test-records.cjs'),{isCommittedTestResult}=require('../lib/goal-test.cjs'),root=fs.mkdtempSync(path.join(os.tmpdir(),'gtam-sealed-test-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 const f=fixture(),loadRecord=(id,context)=>findRecord(id,context,root),result=await runGoalTest(f.app,target,settings,{...f.options,record:event=>appendRecord(event,root),loadRecord});
 assert.equal(isCommittedTestResult(result,target,settings,{loadRecord}),true);assert.equal(isCommittedTestResult({...result,passed:false},target,settings,{loadRecord}),false);assert.equal(isCommittedTestResult(result,{thread:{...target.thread,id:'different-source'}},settings,{loadRecord}),false);assert.equal(isCommittedTestResult(result,target,{...settings,expectedAnswer:'22'},{loadRecord}),false);
 appendRecord({type:'test',at:new Date().toISOString(),threadId:result.threadId,...result.provenance,result:{...result,passed:false,outcome:'invalid',validity:'invalid',reason:'superseded_evidence'}},root);assert.equal(isCommittedTestResult(result,target,settings,{loadRecord}),false);
});
test("an observation timeout retains the running test and later validates that exact object",async()=>{
 const f=fixture();f.temp.thread.status.type='active';let waits=0;f.options.waitForTest=async()=>{waits++;return false;};
 const pending=await runGoalTest(f.app,target,settings,f.options),creation=f.calls.find(call=>call.name==='record'&&call.args.type==='created').args;
 assert.equal(pending.passed,false);assert.equal(pending.lifecycle,'timeout_unknown');assert.equal(pending.reason,'test_timeout');assert.equal(f.calls.some(call=>call.name==='delete_thread'),false);
 f.temp.thread.status.type='idle';const completed=await runGoalTest(f.app,target,settings,{...f.options,existing:creation.creation,loadRecord:()=>({creation,result:pending,deleted:false})});
 assert.equal(completed.passed,true);assert.equal(completed.lifecycle,'completed');assert.equal(completed.threadId,pending.threadId);assert.equal(f.calls.filter(call=>call.name==='create_thread').length,1);assert.equal(waits,2);
});
test("a failed observation leaves occupancy unknown while a late inactive snapshot may still complete",async()=>{
 const failed=fixture();failed.options.waitForTest=async()=>{throw new Error('read_connection_lost');};const unknown=await runGoalTest(failed.app,target,settings,failed.options);assert.equal(unknown.lifecycle,'timeout_unknown');assert.equal(unknown.passed,false);assert.equal(failed.calls.some(call=>call.name==='delete_thread'),false);
 const late=fixture();late.options.waitForTest=async()=>false;const result=await runGoalTest(late.app,target,settings,late.options);assert.equal(result.lifecycle,'completed');assert.equal(result.passed,true);
});
test("the creation intent is durable before dispatch and a failed intent write creates no chat",async()=>{
 const f=fixture(),original=f.app.call;f.app.call=async(name,args)=>{if(name==='create_thread'){const intent=f.calls.findLast(call=>call.name==='record'&&call.args.type==='creation_intent')?.args;assert.ok(intent);assert.equal(intent.directoryName,args.target.directoryName);assert.equal(intent.question,undefined);assert.equal(intent.expectedAnswer,undefined);assert.equal(intent.prompt,undefined);}return original(name,args);};
 assert.equal((await runGoalTest(f.app,target,settings,f.options)).passed,true);
 const failed=fixture();failed.options.record=()=>{throw new Error('disk_full');};const result=await runGoalTest(failed.app,target,settings,failed.options);assert.equal(result.reason,'test_record_failed');assert.equal(result.lifecycle,'completed');assert.equal(failed.calls.some(call=>call.name==='create_thread'),false);
});
test("a lost creation response leaves a durable exact intent rather than permitting another creation",async t=>{
 const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),{appendRecord,findRecord,pendingTestRecords}=require('../lib/test-records.cjs'),root=fs.mkdtempSync(path.join(os.tmpdir(),'gtam-creation-unknown-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 const f=fixture(),original=f.app.call;f.app.call=async(name,args)=>{const value=await original(name,args);if(name==='create_thread')throw new Error('response_lost');return value;};
 const options={...f.options,requestKey:'lost-creation-attempt',record:event=>appendRecord(event,root),loadRecord:(id,context)=>findRecord(id,context,root)},result=await runGoalTest(f.app,target,settings,options);assert.equal(result.lifecycle,'timeout_unknown');assert.equal(result.passed,false);assert.match(result.creationId,/^[a-f0-9-]{36}$/u);
 const pending=pendingTestRecords(root);assert.equal(pending.length,1);assert.equal(pending[0].intent.creationId,result.creationId);assert.equal(pending[0].threadId,undefined);assert.equal(f.calls.filter(call=>call.name==='create_thread').length,1);
 const repeated=await runGoalTest(f.app,target,settings,options);assert.equal(repeated.reason,'test_creation_unknown');assert.equal(repeated.creationId,result.creationId);assert.equal(f.calls.filter(call=>call.name==='create_thread').length,1);
});
test("the exact creation receipt survives a failed creation audit and resumes without another model",async t=>{
 const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),{appendRecord,findRecord,pendingTestRecords}=require('../lib/test-records.cjs'),root=fs.mkdtempSync(path.join(os.tmpdir(),'gtam-creation-audit-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 const f=fixture();let receipt,failed=false;const record=event=>{if(event.type==='created'&&!failed){failed=true;throw new Error('creation_audit_failed');}appendRecord(event,root);},loadRecord=(id,context)=>findRecord(id,context,root);
 const first=await runGoalTest(f.app,target,settings,{...f.options,record,loadRecord,onCreated:info=>receipt=structuredClone(info)});assert.equal(first.passed,false);assert.equal(first.lifecycle,'timeout_unknown');assert.equal(receipt.threadId,'temporary');assert.equal(pendingTestRecords(root).length,1);
 const second=await runGoalTest(f.app,target,settings,{...f.options,record,loadRecord,existing:receipt});assert.equal(second.passed,true);assert.equal(second.threadId,'temporary');assert.equal(f.calls.filter(call=>call.name==='create_thread').length,1);assert.equal(pendingTestRecords(root).length,0);
});
test("a failed running-state save recovers the durable creation by the same request key",async t=>{
 const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),{appendRecord,findRecord}=require('../lib/test-records.cjs'),root=fs.mkdtempSync(path.join(os.tmpdir(),'gtam-creation-restart-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 const f=fixture(),options={...f.options,requestKey:'same-context-attempt-1',record:event=>appendRecord(event,root),loadRecord:(id,context)=>findRecord(id,context,root)};
 const first=await runGoalTest(f.app,target,settings,{...options,onCreated:()=>{throw new Error('state_write_failed');}});assert.equal(first.lifecycle,'timeout_unknown');assert.equal(first.passed,false);
 f.app.callerId='new-scanner';const second=await runGoalTest(f.app,target,settings,options);assert.equal(second.passed,true);assert.equal(second.threadId,first.threadId);assert.equal(f.calls.filter(call=>call.name==='create_thread').length,1);
});
test("a worker exit immediately after its creation audit is recovered by another process",async t=>{
 const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),{spawnSync}=require('node:child_process'),{appendRecord,findRecord}=require('../lib/test-records.cjs'),root=fs.mkdtempSync(path.join(os.tmpdir(),'gtam-creation-process-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 const script=`const path=require('node:path'),[repo,root,targetJson,settingsJson]=process.argv.slice(1),target=JSON.parse(targetJson),settings=JSON.parse(settingsJson),{runGoalTest}=require(path.join(repo,'lib/goal-test.cjs')),{appendRecord}=require(path.join(repo,'lib/test-records.cjs'));
 runGoalTest({callerId:target.thread.id,async call(name,args){if(name!=='create_thread')throw new Error('unexpected_read_before_crash');return {threadId:'temporary',hostId:'local',projectlessOutputDirectory:path.join(process.env.USERPROFILE,'Documents/Codex',args.target.directoryName,'outputs')};}},target,settings,{requestKey:'crashed-creation',record:event=>{appendRecord(event,root);if(event.type==='created')process.exit(23);}}).catch(()=>process.exit(24));`;
 const child=spawnSync(process.execPath,['--require',path.resolve(__dirname,'fixtures/no-personal-config.cjs'),'-e',script,path.resolve(__dirname,'..'),root,JSON.stringify(target),JSON.stringify(settings)],{windowsHide:true,encoding:'utf8',timeout:15000});assert.equal(child.status,23,child.stderr);
 const creation=findRecord(undefined,{requestKey:'crashed-creation'},root).creation,f=fixture();f.temp.thread.cwd=path.dirname(creation.creation.projectlessOutputDirectory);f.temp.thread.title=creation.creation.title;f.raw[0].payload.cwd=f.temp.thread.cwd;f.raw.splice(2,0,{type:'response_item',payload:{type:'message',role:'user',content:[{type:'input_text',text:buildPrompt(settings)}]}});
 const original=f.app.call;f.app.call=async(name,args)=>{assert.notEqual(name,'create_thread');return original(name,args);};
 const recovered=await runGoalTest(f.app,target,settings,{...f.options,requestKey:'crashed-creation',record:event=>appendRecord(event,root),loadRecord:(id,context)=>findRecord(id,context,root)});assert.equal(recovered.passed,true);assert.equal(recovered.threadId,'temporary');assert.equal(fs.readFileSync(require('../lib/test-records.cjs').recordPaths(root).journal,'utf8').trim().split(/\r?\n/u).map(line=>JSON.parse(line)).filter(row=>row.type==='created').length,1);
});
test("the transcript reader selects only the requested chat from the local index",t=>{
 const fs=require("node:fs"),path=require("node:path"),os=require("node:os"),{DatabaseSync}=require("node:sqlite");
 const root=fs.mkdtempSync(path.join(os.tmpdir(),"compact-transcript-"));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 const file=path.join(root,"fresh.jsonl"),raw=fixture().options.readTranscript();fs.writeFileSync(file,raw);
 const db=new DatabaseSync(path.join(root,"state_5.sqlite"));db.exec("CREATE TABLE threads (id TEXT,rollout_path TEXT)");db.prepare("INSERT INTO threads VALUES (?,?)").run("temporary",file);db.close();
 assert.equal(readTestTranscript("temporary",root),raw);assert.throws(()=>readTestTranscript("unrelated",root),/test_transcript_unavailable/u);
});
