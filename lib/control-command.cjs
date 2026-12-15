const {findControlOwner}=require('./control-owner.cjs'),{connectControl}=require('./control-client.cjs');
const {sameGoal}=require('./recovery.cjs');
const {isExpectedCompact}=require('./compact-observation.cjs');
function sameNativeGoal(actual,expected,id){
 if(!expected)return actual===null;
 return actual?.threadId===id&&actual.objective===expected.objective&&(actual.tokenBudget??null)===expected.token_budget&&Number.isSafeInteger(actual.tokensUsed)&&actual.tokensUsed>=expected.tokens_used&&(expected.time_used_seconds==null||typeof actual.timeUsedSeconds==='number'&&actual.timeUsedSeconds>=expected.time_used_seconds);
}
async function command(deps,home,snapshot,settings,action,options={},io={}){
 const find=io.find||findControlOwner,connect=io.connect||connectControl,timeoutMs=settings.uiTimeoutSeconds*1000,id=snapshot.thread.id;
 let client,boundary=false,failure,result;
 try{
  if(!['compact','pause','resume'].includes(action)||!Object.hasOwn(options,'expectedGoal'))throw new Error('control_original_goal_required');
  if(action!=='compact'&&!options.expectedGoal)throw new Error('control_goal_missing');
  if(action==='pause'&&options.expectedGoal.status!=='active'||action==='resume'&&!['paused','blocked'].includes(options.expectedGoal.status))throw new Error('control_goal_state_changed');
  const owner=await find({home,timeoutMs});client=await connect({...owner,timeoutMs});
  const beforeSend=async()=>{
   try{
    const currentOwner=await find({home,timeoutMs});
    if(['serverPid','gatewayPid','nonce','socketPath','executable'].some(key=>currentOwner[key]!==owner[key]))throw new Error('control_owner_changed');
    let cursor,loaded=false;const seen=new Set();
    do{const page=await client.request('thread/loaded/list',cursor?{cursor}:{});if(!Array.isArray(page.data))throw new Error('control_loaded_list_invalid');loaded=page.data.includes(id);cursor=page.nextCursor;if(cursor&&seen.has(cursor))throw new Error('control_loaded_list_invalid');seen.add(cursor);}while(!loaded&&cursor);
    if(!loaded)throw new Error('control_target_not_loaded');
    const nativeGoal=(await client.request('thread/goal/get',{threadId:id})).goal??null;
    if(action!=='compact'&&!nativeGoal)throw new Error('control_goal_missing');
    if(!sameNativeGoal(nativeGoal,options.expectedGoal,id)||options.expectedGoal&&nativeGoal.status!==options.expectedGoal.status)throw new Error('control_goal_changed');
    const fresh=await deps.read(id),goal=await deps.goal(id);
    if(fresh.evidence&&fresh.evidence.completeness!=="complete")throw new Error("source_evidence_incomplete");
    const unchangedGoal=options.expectedGoal?sameGoal(options.expectedGoal,goal)&&goal.status===options.expectedGoal.status:goal==null;
    const turnId=snapshot.turns?.[0]?.id;
    const resumingCompact=action==='resume'&&turnId&&isExpectedCompact(snapshot,turnId)&&isExpectedCompact(fresh,turnId);
    if(!unchangedGoal||fresh.thread.id!==id||fresh.thread.model!==snapshot.thread.model||fresh.thread.reasoningEffort!==snapshot.thread.reasoningEffort||fresh.turns?.[0]?.id!==turnId||action!=='pause'&&!resumingCompact&&fresh.thread.status?.type==='active')throw new Error('control_target_changed');
    if(!io.inspectOnly){await options.onCommandAttempt?.();boundary=true;}
   }catch(error){throw Object.assign(error,{delivery:'not_sent'});}
  };
  if(io.inspectOnly){await beforeSend();result={available:true};}
  else{
   const method=action==='compact'?'thread/compact/start':'thread/goal/set';
   const status=action==='pause'?'paused':'active';
   const params=action==='compact'?{threadId:id}:{threadId:id,status,origin:'automatic'};
   const reply=await client.request(method,params,{beforeSend});
   if(!reply||typeof reply!=='object'||Array.isArray(reply))throw new Error('control_mutation_reply_invalid');
   result={commandAttempted:true,action,method,threadId:id};
   if(action!=='compact'){
    const after=await deps.goal(id);
    if(!sameNativeGoal(reply.goal,options.expectedGoal,id)||reply.goal.status!==status||!sameGoal(options.expectedGoal,after)||after.status!==status)throw new Error('control_goal_receipt_unconfirmed');
    Object.assign(result,{scope:'thread',confirmed:true,goalId:after.goal_id,status});
   }
  }
 }catch(error){failure=error;if(!boundary)failure.delivery='not_sent';else failure.delivery??='unknown';}
 try{await client?.close();}catch(error){if(failure)failure.cleanupReason=error.message;else failure=Object.assign(error,{delivery:boundary?'unknown':'not_sent'});}
 if(failure)throw failure;return result;
}
async function probeGoalControl(deps,home,snapshot,settings,action,options={},io={}){
 if(!['pause','resume'].includes(action))return false;
 try{return (await command(deps,home,snapshot,settings,action,options,{...io,inspectOnly:true})).available===true;}
 catch{return false;}
}
module.exports={command,probeGoalControl};
