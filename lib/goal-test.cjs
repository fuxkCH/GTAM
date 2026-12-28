const {randomUUID,createHash}=require("node:crypto");
const fs=require("node:fs");
const path=require("node:path");
const {DatabaseSync}=require("node:sqlite");
const {waitForIdle}=require("./thread-events.cjs");
const {appendRecord,findRecord}=require("./test-records.cjs");
const {registeredOwner,verifyDeletion}=require("./test-ownership.cjs");
const defaultTest={
 question:"你不许搜索网络，不许基于过去的答案，要从零开始思考回答以下问题：\n袋子里有三种口味的糖——苹果、桃子、西瓜。每种口味又有两种形状，圆形和五角星。摸糖的时候，形状靠手感就能分辨。\n不同口味和形状的数量如下。\n圆形：苹果7，桃子9，西瓜8。\n五角星：苹果7，桃子6，西瓜4。\n问题是：最少取多少颗，能保证手里同时有一组「圆形苹果 + 五角星桃子」或者「五角星苹果 + 圆形桃子」？",
 expectedAnswer:"21",timeoutSeconds:300
};
const digest=text=>createHash("sha256").update(text).digest("hex");
function buildPrompt(settings) {
 return settings.question+"\n\n这是一次独立的无工具推理测试。不得搜索网络，不得查看任何历史聊天、文件或既往答案，不得调用任何工具。请给出独立推理，并在最后单独一行写“最终答案：<你的答案>”。";
}
function answerOf(reply) {
 const lines=reply.trim().split(/\r?\n/).map(line=>line.trim()).filter(Boolean);
 const matches=lines.filter(line=>/^最终答案\s*[:：]/u.test(line));
 if(matches.length!==1 || matches[0]!==lines.at(-1))return null;
 return matches[0].replace(/^最终答案\s*[:：]\s*/u,"").normalize("NFKC").trim();
}
function checkAnswer(reply,expected) {
 let answer=answerOf(reply);if(answer===null)return false;
 const wanted=String(expected).normalize("NFKC").trim();
 if(/^\d+$/u.test(wanted))answer=answer.replace(/\s*颗\s*[。. ]?$/u,"").replace(/[。.]$/u,"").trim();
 return answer===wanted;
}
function testConclusion(reason){
 const outcome=reason==="test_answer_incorrect"?"fail":reason?"invalid":"pass";
 return {outcome,validity:outcome==="invalid"?"invalid":"valid",passed:outcome==="pass",reason};
}
function proofHash(result){
 const fields=['validationVersion','outcome','validity','passed','reason','lifecycle','threadId','turnId','model','reasoningEffort','answer','replyHash','questionHash','transcriptHash'];
 return digest(JSON.stringify({values:fields.map(key=>result[key]??null),provenance:Object.entries(result.provenance||{}).sort(([a],[b])=>a.localeCompare(b))}));
}
function sealResult(result,context){const value={...result,provenance:{...context},validationVersion:1,sealed:true};value.proofHash=proofHash(value);return value;}
function isSealedTestResult(result,context={}){
 if(!result||result.sealed!==true||result.validationVersion!==1||typeof result.threadId!=="string"||!result.threadId||!result.provenance)return false;
 const conclusion=testConclusion(result.reason);if(['outcome','validity','passed'].some(key=>result[key]!==conclusion[key]))return false;
 if(!['completed','timeout_unknown'].includes(result.lifecycle)||result.validity==='valid'&&result.lifecycle!=='completed')return false;
 if(['sourceThreadId','callerThreadId','settingsHash','promptHash','model','reasoningEffort'].some(key=>typeof result.provenance[key]!=="string"||!result.provenance[key])||Object.entries(context).some(([key,value])=>result.provenance[key]!==value))return false;
 if(result.model!==result.provenance.model||result.reasoningEffort!==result.provenance.reasoningEffort)return false;
 if(result.validity==="valid"&&(!result.turnId||['replyHash','questionHash','transcriptHash'].some(key=>!/^[a-f0-9]{64}$/u.test(result[key]||""))))return false;
 return /^[a-f0-9]{64}$/u.test(result.proofHash||"")&&result.proofHash===proofHash(result);
}
function isCommittedTestResult(result,target,settings,{loadRecord=findRecord}={}){
 const context={sourceThreadId:target.thread.id,model:target.thread.model,reasoningEffort:target.thread.reasoningEffort,settingsHash:digest(JSON.stringify(settings)),promptHash:digest(buildPrompt(settings))};
 if(!isSealedTestResult(result,context))return false;
 try{const saved=loadRecord(result.threadId,result.provenance);return !!saved?.creation&&isSealedTestResult(saved.result,context)&&saved.result.proofHash===result.proofHash&&!registeredOwner(saved.creation.creation,saved.creation,result.provenance);}catch{return false;}
}
function readTestTranscript(id,home=process.env.CODEX_HOME||path.join(process.env.USERPROFILE,".codex")) {
 const db=new DatabaseSync(path.join(home,"state_5.sqlite"),{readOnly:true});
 let row;try{row=db.prepare("SELECT rollout_path FROM threads WHERE id=?").get(id);}finally{db.close();}
 if(!row?.rollout_path)throw new Error("test_transcript_unavailable");
 return fs.readFileSync(row.rollout_path,"utf8");
}
function verifyTestTranscript(raw,id,turnId,expected) {
 let rows;try{rows=raw.trim().split(/\r?\n/).map(line=>JSON.parse(line));}catch{return {reason:"test_transcript_invalid"};}
 const sessions=rows.filter(row=>row.type==="session_meta");
 const events=kind=>rows.filter(row=>row.type==="event_msg"&&row.payload?.type===kind);
 if(sessions.length!==1||sessions[0].payload?.id!==id||events("task_started").length!==1||events("task_started")[0].payload.turn_id!==turnId||rows.some(row=>row.type==="compacted"))return {reason:"test_not_fresh"};
 if(events("task_complete").length!==1||events("task_complete")[0].payload.turn_id!==turnId)return {reason:"test_transcript_incomplete"};
 let modelStarted=false,receipts=0;
 for(const row of rows.filter(row=>row.type==="response_item")) {
  const item=row.payload||{};
  if(item.type==="function_call_output"&&item.name==="create_thread"&&item.namespace==="codex_app"&&!modelStarted&&receipts++===0)continue;
  if(item.type==="configuration_update"&&!modelStarted)continue;
  // Native code-mode seeds developer tool declarations before model output.
  if(item.type==="additional_tools"&&item.role==="developer"&&!modelStarted)continue;
  if(item.type==="reasoning"){modelStarted=true;continue;}
  if(item.type==="message"&&["system","developer","user","assistant"].includes(item.role)) {
   if(item.role==="assistant")modelStarted=true;
   else if(modelStarted)return {reason:"test_not_fresh"};
   continue;
  }
  return {reason:"test_used_tools"};
 }
 if(expected){
  const contexts=rows.filter(row=>row.type==="turn_context");
  if(!contexts.length||contexts.some(row=>row.payload?.turn_id!==turnId))return {reason:"test_transcript_context_invalid"};
  if(contexts.some(({payload:context})=>context.model!==expected.model||(context.effort??context.reasoning_effort)!==expected.reasoningEffort||context.effort!=null&&context.reasoning_effort!=null&&context.effort!==context.reasoning_effort))return {reason:"test_transcript_model_mismatch"};
  const messages=rows.filter(row=>row.type==="response_item"&&row.payload?.type==="message"&&row.payload.role==="assistant").map(row=>row.payload);
  const finals=messages.filter(message=>message.phase==="final"),final=finals.length===1?finals[0]:finals.length===0?messages.filter(message=>message.phase!=="analysis").at(-1):null;
  if(!final||!Array.isArray(final.content)||!final.content.length||final.content.some(item=>item.type!=="output_text"||typeof item.text!=="string"))return {reason:"test_transcript_answer_missing"};
  if(final.content.map(item=>item.text).join("")!==expected.reply)return {reason:"test_transcript_answer_mismatch"};
 }
 return {transcriptHash:digest(raw)};
}
function ownsOutput(directory,base=path.join(process.env.USERPROFILE,"Documents/Codex")) {
 if(!directory)return false;
 const output=path.resolve(directory),parent=path.dirname(output);
 const relative=path.relative(base,output);
 return !relative.startsWith("..")&&!path.isAbsolute(relative)&&path.basename(output)==="outputs"&&path.basename(parent).startsWith("compact-model-test-");
}
function cleanupOutput(directory,base=path.join(process.env.USERPROFILE,"Documents/Codex")) {
 if(!directory)return;
 if(!ownsOutput(directory,base))return "test_output_path_not_owned";
 const output=path.resolve(directory),parent=path.dirname(output);
 let warning;
 for(const owned of [output,path.join(parent,"work")]){
  if(!fs.existsSync(owned))continue;
  if(fs.readdirSync(owned).length){warning="test_output_not_empty";continue;}
  fs.rmdirSync(owned);
 }
 if(fs.existsSync(parent)&&!fs.readdirSync(parent).length)fs.rmdirSync(parent);
 return warning;
}
async function runGoalTest(app,target,settings,{onCreated=()=>{},existing,requestKey,readTranscript=readTestTranscript,record=appendRecord,loadRecord=findRecord,inspectTest,deleteTest,markReadTest,waitForTest=(id,timeoutMs)=>waitForIdle(targetId=>app.call("read_thread",{threadId:targetId,includeTurns:false}),id,{timeoutMs})}={}) {
 const {model,reasoningEffort}=target.thread;
 if(!model || !reasoningEffort)return testConclusion("target_model_settings_unavailable");
 const context={sourceThreadId:target.thread.id,callerThreadId:app.callerId||target.thread.id,settingsHash:digest(JSON.stringify(settings)),model,reasoningEffort,promptHash:digest(buildPrompt(settings))};
 if(existing?.creationId)context.creationId=existing.creationId;
 if(requestKey)context.requestKey=requestKey;
 const startedAt=new Date().toISOString();let test=existing;let result,finishedAt,creation,alreadyDeleted=false,lifecycle=test?'timeout_unknown':'completed';
 try {
  const lookup={...context};delete lookup.callerThreadId;
  const saved=test?.threadId||requestKey?loadRecord(test?.threadId,lookup):undefined;
  creation=saved?.creation;
  if(!test&&creation){test={...creation.creation};lifecycle='timeout_unknown';if(test.creationId)context.creationId=test.creationId;}
  const originalCaller=creation?.callerThreadId||saved?.intent?.callerThreadId;if(originalCaller)context.callerThreadId=originalCaller;
  if(!test&&saved?.intent){context.creationId=saved.intent.creationId;lifecycle='timeout_unknown';throw new Error("test_creation_unknown");}
  if(!creation&&saved?.intent&&test?.threadId){
   if(test.directoryName!==saved.intent.directoryName||test.creationId!==saved.intent.creationId)throw new Error("test_creation_receipt_mismatch");
   creation={...context,type:"created",at:saved.intent.at,threadId:test.threadId,createdBy:"compact-on-trigger",creation:{...test,title:saved.intent.title}};
   if(registeredOwner(test,creation,context))throw new Error("test_chat_not_owned");
   await record(creation);
  }
  if(saved?.result){
   alreadyDeleted=saved.deleted===true;
   if(isSealedTestResult(saved.result,context)&&saved.result.lifecycle!=='timeout_unknown'){result={...saved.result};delete result.cleanupError;lifecycle=result.lifecycle;}
   else if(alreadyDeleted){result={...testConclusion("test_result_unsealed"),threadId:test.threadId,model,reasoningEffort};lifecycle='completed';}
  }
  if(!result){
  if(!test) {
   const creationId=randomUUID(),directoryName="compact-model-test-"+creationId.slice(0,12),title="Compact 插件临时模型测试";context.creationId=creationId;
   try{await record({...context,type:"creation_intent",at:startedAt,createdBy:"compact-on-trigger",directoryName,title});}catch{throw new Error("test_record_failed");}
   lifecycle='timeout_unknown';
   test={...await app.call("create_thread",{title,prompt:buildPrompt(settings),model,thinking:reasoningEffort,target:{type:"projectless",directoryName}}),directoryName,creationId};
   if(!test.threadId)throw new Error("temporary_chat_not_created");
   creation={...context,type:"created",at:startedAt,threadId:test.threadId,createdBy:"compact-on-trigger",creation:{...test,title}};
   const owner=registeredOwner(test,creation,context);if(owner)throw new Error("test_chat_not_owned");
   try{await onCreated({threadId:test.threadId,hostId:test.hostId,projectlessOutputDirectory:test.projectlessOutputDirectory,directoryName,creationId,startedAt});}finally{await record(creation);}
  }
  if(registeredOwner(test,creation,context))throw new Error("test_chat_not_owned");
  await waitForTest(test.threadId,settings.timeoutSeconds*1000);
  const snapshot=await app.call("read_thread",{threadId:test.threadId,turnLimit:2,itemLimit:100,maxOutputCharsPerItem:20000});
  const turn=snapshot?.turns?.[0];
  if(snapshot?.thread.id===test.threadId&&snapshot.thread.status?.type!=="active"&&['completed','failed','interrupted'].includes(turn?.status))lifecycle='completed';
  if(typeof turn?.completedAt==="number")finishedAt=new Date(turn.completedAt*1000).toISOString();
  const messages=turn?.items?.filter(item=>item.type==="agentMessage")||[];
  const final=messages.filter(item=>item.phase==="final").at(-1)||messages.at(-1);
  const reply=final?.text||"";
  const forbidden=(turn?.items||[]).some((item,index)=>{
   // Codex seeds a new projectless chat with this creation receipt. It is
   // infrastructure, preceding model reasoning, rather than a model tool use.
   if(index===0 && item.type==="functionCallOutput" && item.name==="create_thread" && item.namespace==="codex_app")return false;
   return !["userMessage","reasoning","agentMessage","plan"].includes(item.type);
  });
  let reason;
  if(snapshot?.thread.id!==test.threadId)reason="test_chat_changed";
  else if(snapshot?.thread.model!==model || snapshot?.thread.reasoningEffort!==reasoningEffort)reason="test_model_mismatch";
  else if(snapshot.thread.status?.type==="active")reason="test_timeout";
  else if(snapshot.turns.length!==1 || snapshot.page?.hasMore)reason="test_not_fresh";
  else if(forbidden)reason="test_used_tools";
  else if(['completed','failed'].includes(turn?.status)&&!reply.trim())reason="test_no_reply";
  else if(turn?.status!=="completed")reason="test_turn_failed";
  let transcript={};
  if(!reason)try{transcript=verifyTestTranscript(await readTranscript(test.threadId),test.threadId,turn.id,{model,reasoningEffort,reply});reason=transcript.reason;}catch{reason="test_transcript_unavailable";}
  if(!reason){if(!answerOf(reply))reason="test_answer_format_invalid";else if(!checkAnswer(reply,settings.expectedAnswer))reason="test_answer_incorrect";}
  result={...testConclusion(reason),threadId:test.threadId,turnId:turn?.id,model,reasoningEffort,answer:answerOf(reply),replyHash:digest(reply),questionHash:digest(settings.question),...transcript};
  }
 } catch(error) {result={...testConclusion(error.message),threadId:test?.threadId,model,reasoningEffort};}
 result.lifecycle=lifecycle;
 if(context.creationId)result.creationId=context.creationId;
  if(test?.threadId) {
   const owned=ownsOutput(test.projectlessOutputDirectory)&&test.threadId!==target.thread.id&&!registeredOwner(test,creation,context);
   if(!owned)Object.assign(result,testConclusion("test_chat_not_owned"));
   else if(result.validity==="valid"&&!alreadyDeleted){const denied=await verifyDeletion(app,test,creation,context,result,{readTranscript,verifyTranscript:verifyTestTranscript,inspect:inspectTest});if(denied)Object.assign(result,testConclusion(denied));}
   const entry={threadId:test.threadId,...context};let recorded=false;
   try{const committed=sealResult(result,context);await record({...entry,type:"test",at:new Date().toISOString(),startedAt:test.startedAt||startedAt,finishedAt:finishedAt||new Date().toISOString(),result:committed});result=committed;recorded=true;}
   catch(error){result={...result,...testConclusion("test_record_failed"),sealed:false,proofHash:null,cleanupError:error.message};}
   if(owned) {
    try {
     if(recorded) {
      const denied=result.validity==="invalid"?result.reason:alreadyDeleted?undefined:await verifyDeletion(app,test,creation,context,result,{readTranscript,verifyTranscript:verifyTestTranscript,inspect:inspectTest});
      if(denied){result.cleanupError=denied;result.cleanupPending=true;await record({...entry,type:"cleanup",at:new Date().toISOString(),deleted:false,reason:denied});}
      else {if(!alreadyDeleted){
        if(typeof markReadTest==="function")try{await markReadTest({threadId:test.threadId,hostId:test.hostId});}catch{}
        // Recheck registered ownership at the native send boundary and confirm removal.
        if(typeof deleteTest!=="function")throw new Error("test_conditional_delete_unavailable");
        const removed=await deleteTest({test:{...test},creation:structuredClone(creation),expected:{...context,threadId:test.threadId,turnId:result.turnId,transcriptHash:result.transcriptHash,proofHash:result.proofHash,requireNoGoal:true,requireNoRelatedChats:true}});
        if(removed?.deleted!==true||removed.threadId!==test.threadId)throw new Error(removed?.reason||"test_delete_unconfirmed");
        if(removed.cleanupError)result.cleanupError=removed.cleanupError;
       }
       result.deleted=true;result.cleanupPending=false;await record({...entry,type:"cleanup",at:new Date().toISOString(),deleted:true});}
     }
    } catch(error) {
     result.cleanupError=error.message;result.cleanupPending=!result.deleted;
     try{await record({...entry,type:"cleanup",at:new Date().toISOString(),deleted:result.deleted===true,reason:result.cleanupError});}catch{}
    }
    if(result.deleted)try{const warning=cleanupOutput(test.projectlessOutputDirectory);if(warning)result.cleanupError=warning;}catch(error){result.cleanupError=error.message;}
   }
  }
 return result;
}
module.exports={defaultTest,buildPrompt,answerOf,checkAnswer,runGoalTest,cleanupOutput,readTestTranscript,verifyTestTranscript,isSealedTestResult,isCommittedTestResult};
