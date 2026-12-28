const path=require("node:path"),crypto=require("node:crypto"),{DatabaseSync}=require("node:sqlite");
const canonical=value=>path.resolve(String(value).replace(/^\\\\\?\\/u,"")).toLowerCase();
function registeredOwner(test,proof,context) {
 if(!proof||proof.createdBy!=="compact-on-trigger"||proof.threadId!==test.threadId||test.threadId===context.sourceThreadId)return "test_chat_not_registered";
 if(Object.entries(context).some(([key,value])=>proof[key]!==value))return "test_creation_context_mismatch";
 const created=proof.creation;
 if(!created||created.threadId!==test.threadId||(test.hostId||"local")!=="local"||(created.hostId||"local")!=="local"||created.directoryName!==test.directoryName||!/^compact-model-test-[a-f0-9]{8}-[a-f0-9]{3}$/u.test(created.directoryName))return "test_creation_receipt_mismatch";
 const expected=path.dirname(created.projectlessOutputDirectory);
 if(path.basename(expected)!==created.directoryName||canonical(created.projectlessOutputDirectory)!==canonical(test.projectlessOutputDirectory)||path.basename(test.projectlessOutputDirectory)!=="outputs")return "test_creation_directory_mismatch";
 const base=canonical(path.join(process.env.USERPROFILE,"Documents/Codex"))+path.sep;
 if(!canonical(expected).startsWith(base))return "test_creation_directory_mismatch";
}
function inspectTest(threadId,home=process.env.CODEX_HOME||path.join(process.env.USERPROFILE,".codex")) {
 const state=new DatabaseSync(path.join(home,"state_5.sqlite"),{readOnly:true});let thread,related;
 try{thread=state.prepare("SELECT cwd FROM threads WHERE id=?").get(threadId);related=state.prepare("SELECT id FROM threads WHERE id<>? AND (attached_thread_parent_id=? OR source LIKE ? OR thread_source LIKE ?) LIMIT 1").get(threadId,threadId,"%"+threadId+"%","%"+threadId+"%");}finally{state.close();}
 const goals=new DatabaseSync(path.join(home,"goals_1.sqlite"),{readOnly:true});let goal;
 try{goal=goals.prepare("SELECT goal_id FROM thread_goals WHERE thread_id=?").get(threadId);}finally{goals.close();}
 return {exists:!!thread,cwd:thread?.cwd,hasGoal:!!goal,hasRelatedChats:!!related};
}
function findCreationThreads(cwd,home=process.env.CODEX_HOME||path.join(process.env.USERPROFILE,".codex")){
 const db=new DatabaseSync(path.join(home,"state_5.sqlite"),{readOnly:true});
 try{return db.prepare("SELECT id FROM threads WHERE archived=0 AND lower(replace(cwd,char(92),'/'))=? LIMIT 2").all(canonical(cwd).replace(/\\/gu,"/")).map(row=>row.id);}finally{db.close();}
}
function delegationPrompt(receipt,caller){
 const match=String(receipt.output).match(/^<codex_delegation>\n  <source_thread_id>([^<>]+)<\/source_thread_id>\n  <input>([\s\S]*)<\/input>\n<\/codex_delegation>$/u);
 return match&&match[1]===caller?match[2].replace(/&lt;/gu,"<").replace(/&gt;/gu,">").replace(/&quot;/gu,'"').replace(/&apos;/gu,"'").replace(/&amp;/gu,"&"):undefined;
}
async function reconcileCreation(app,intent,{find=findCreationThreads,readTranscript,inspect=inspectTest}={}){
 if(intent?.type!=="creation_intent"||intent.createdBy!=="compact-on-trigger"||!/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u.test(intent.creationId||"")||intent.directoryName!=="compact-model-test-"+intent.creationId.slice(0,12))throw new Error("test_creation_intent_invalid");
 const cwd=path.join(process.env.USERPROFILE,"Documents/Codex",intent.directoryName),ids=await find(cwd);if(!ids.length)return;
 if(ids.length!==1||!ids[0]||[intent.sourceThreadId,intent.callerThreadId].includes(ids[0]))throw new Error("test_creation_candidate_ambiguous");
 const id=ids[0],safe=()=>{const local=inspect(id);if(!local.cwd||canonical(local.cwd)!==canonical(cwd)||local.hasGoal||local.hasRelatedChats)throw new Error("test_creation_candidate_changed");};safe();
 let rows;try{rows=(await readTranscript(id)).trim().split(/\r?\n/u).map(line=>JSON.parse(line));}catch{throw new Error("test_creation_transcript_unavailable");}
 const sessions=rows.filter(row=>row.type==="session_meta");if(sessions.length!==1||sessions[0].payload?.id!==id||!sessions[0].payload.cwd||canonical(sessions[0].payload.cwd)!==canonical(cwd))throw new Error("test_creation_session_mismatch");
 const receipts=rows.filter(row=>row.type==="response_item"&&row.payload?.type==="function_call_output"&&row.payload.name==="create_thread"&&row.payload.namespace==="codex_app"),modelAt=rows.findIndex(row=>row.type==="response_item"&&(row.payload?.type==="reasoning"||row.payload?.type==="message"&&row.payload.role==="assistant"));
 if(receipts.length!==1||modelAt>=0&&rows.indexOf(receipts[0])>modelAt)throw new Error("test_creation_source_receipt_invalid");
 const prompt=delegationPrompt(receipts[0].payload,intent.callerThreadId);if(!prompt||crypto.createHash("sha256").update(prompt).digest("hex")!==intent.promptHash)throw new Error("test_creation_prompt_mismatch");
 const users=rows.filter(row=>row.type==="response_item"&&row.payload?.type==="message"&&row.payload.role==="user");if(users.length>1||users.some(row=>row.payload.content?.map(item=>item.text||"").join("")!==prompt)||rows.some(row=>row.type==="event_msg"&&row.payload?.type==="user_message"))throw new Error("test_creation_user_input");
 const contexts=rows.filter(row=>row.type==="turn_context");if(!contexts.length||contexts.some(({payload})=>payload.model!==intent.model||(payload.effort??payload.reasoning_effort)!==intent.reasoningEffort||payload.effort!=null&&payload.reasoning_effort!=null&&payload.effort!==payload.reasoning_effort))throw new Error("test_creation_model_mismatch");
 const snapshot=await app.call("read_thread",{threadId:id,includeTurns:false});if(snapshot?.thread?.id!==id||canonical(snapshot.thread.cwd)!==canonical(cwd)||snapshot.thread.title!==intent.title||snapshot.thread.projectId||snapshot.thread.hostId&&snapshot.thread.hostId!=="local"||snapshot.thread.model!==intent.model||snapshot.thread.reasoningEffort!==intent.reasoningEffort)throw new Error("test_creation_snapshot_mismatch");safe();
 return {receipt:{threadId:id,hostId:"local",projectlessOutputDirectory:path.join(cwd,"outputs"),directoryName:intent.directoryName,creationId:intent.creationId,startedAt:intent.at},receiptHash:crypto.createHash("sha256").update(receipts[0].payload.output).digest("hex")};
}
async function verifyDeletion(app,test,proof,context,result,{readTranscript,verifyTranscript,inspect=inspectTest}={}) {
 const registration=registeredOwner(test,proof,context);if(registration)return registration;
 try {
  const expected=canonical(path.dirname(test.projectlessOutputDirectory));
  const safe=()=>{const local=inspect(test.threadId);if(local.hasGoal)return "test_chat_has_goal";if(local.hasRelatedChats)return "test_chat_has_related_chats";if(!local.cwd||canonical(local.cwd)!==expected)return "test_index_directory_mismatch";};
  const localReason=safe();if(localReason)return localReason;
  const snapshot=await app.call("read_thread",{threadId:test.threadId,turnLimit:2,itemLimit:100,maxOutputCharsPerItem:0});
  if(snapshot.thread.id!==test.threadId||snapshot.thread.title!==proof.creation.title||snapshot.thread.status?.type==="active"||snapshot.thread.projectId||canonical(snapshot.thread.cwd)!==expected||snapshot.thread.model!==context.model||snapshot.thread.reasoningEffort!==context.reasoningEffort)return "test_chat_changed";
  if(snapshot.turns?.length!==1||snapshot.page?.hasMore||snapshot.turns[0].id!==result.turnId||snapshot.turns[0].status!=="completed")return "test_chat_has_new_turns";
  if((snapshot.turns[0].items||[]).some((item,index)=>!(index===0&&item.type==="functionCallOutput"&&item.name==="create_thread"&&item.namespace==="codex_app")&&!["userMessage","agentMessage","reasoning","plan"].includes(item.type)))return "test_used_tools";
  const raw=await readTranscript(test.threadId),rows=raw.trim().split(/\r?\n/u).map(line=>JSON.parse(line));
  const session=rows.find(row=>row.type==="session_meta");
  if(!session?.payload?.cwd||canonical(session.payload.cwd)!==expected)return "test_transcript_directory_mismatch";
  const receipts=rows.filter(row=>row.type==="response_item"&&row.payload?.type==="function_call_output"&&row.payload.name==="create_thread"&&row.payload.namespace==="codex_app");
  const users=rows.filter(row=>row.type==="response_item"&&row.payload?.type==="message"&&row.payload.role==="user");
  if(users.length>1||rows.some(row=>row.type==="event_msg"&&row.payload?.type==="user_message"))return "test_chat_has_user_input";
  let prompt;
  if(receipts.length===1) {
   prompt=delegationPrompt(receipts[0].payload,context.callerThreadId||context.sourceThreadId);if(prompt===undefined)return "test_source_receipt_mismatch";
  } else if(receipts.length===0&&users.length===1)prompt=users[0].payload.content?.map(item=>item.text||"").join("");
  if(!prompt||crypto.createHash("sha256").update(prompt).digest("hex")!==context.promptHash)return "test_prompt_changed";
  const checked=verifyTranscript(raw,test.threadId,result.turnId);
  if(checked.reason)return checked.reason;
  if(result.transcriptHash&&result.transcriptHash!==checked.transcriptHash)return "test_changed_after_validation";
  return safe();
 }catch(error){return "test_ownership_check_failed: "+error.message;}
}
module.exports={registeredOwner,verifyDeletion,inspectTest,reconcileCreation,findCreationThreads};
