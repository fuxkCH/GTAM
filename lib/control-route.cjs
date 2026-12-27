const {sameGoal,sourceFingerprint}=require('./recovery.cjs');
const {isExpectedCompact}=require('./compact-observation.cjs');
async function executeWithFallback(deps,snapshot,settings,action,options={}) {
 await options.beforeAction?.();
 const id=snapshot.thread.id,beforeGoal=Object.hasOwn(options,'expectedGoal')?options.expectedGoal:await deps.goal(id);
 const run=async (channel,checkTarget)=>({
  ...await deps[channel](snapshot,settings,action,{...options,expectedGoal:beforeGoal,onCommandAttempt:async()=>{
   await options.beforeAction?.();
   if(checkTarget)await checkTarget();
   await options.onCommandAttempt?.({channel});
  }}),channel
 });
 try{
  let currentGoal;try{currentGoal=await deps.goal(id);}catch(error){throw Object.assign(error,{delivery:'not_sent'});}
  if(beforeGoal?!sameGoal(beforeGoal,currentGoal):currentGoal!=null)throw Object.assign(new Error('control_original_goal_changed'),{delivery:'not_sent'});
  return await run('native');
 }
 catch(error){
  if(error.scopeResult)throw error;
  await options.beforeAction?.();
  // Method-not-found is a dispatch refusal. Other RPC errors may occur after
  // execution began, so their messages alone never authorize a second command.
  const notExecuted=error.delivery==='not_sent'||error.delivery==='response_error'&&error.rpcCode===-32601;
  const fail=(reason,reconciliationReason)=>Object.assign(new Error(reason,{cause:error}),{
   delivery:error.delivery,commandAttempted:!notExecuted,safeToRetry:notExecuted,reconciliationReason
  });
  let current,goal;
  try{current=await deps.read(id);goal=await deps.goal(id);}
  catch(readError){throw fail('control_reconciliation_unavailable',readError.message);}
  if(current?.evidence&&current.evidence.completeness!=='complete')throw fail('control_reconciliation_unavailable',current.evidence.reason||'source_evidence_incomplete');
  const sameIdentity=current?.thread?.id===id&&current.thread.model===snapshot.thread.model&&current.thread.reasoningEffort===snapshot.thread.reasoningEffort;
  const sameOriginalGoal=beforeGoal?sameGoal(beforeGoal,goal):goal==null;
  if(!sameIdentity||!sameOriginalGoal)throw fail('control_fallback_target_changed');
  const reconciled=extra=>{
   // Observing the new state proves that no duplicate is needed, not who
   // caused it. In particular, manual recovery must not be credited to us.
   const result={channel:notExecuted?'external':null,attemptedChannel:'native',reconciled:true,...extra};
   deps.log({event:'control_reconciled',action,id,...result});return result;
  };
  if(action==='resume'&&['active','complete'].includes(goal?.status))return reconciled();
  if(action==='pause'){
   if(goal?.status==='paused')return reconciled({confirmed:false,goalId:beforeGoal?.goal_id||null});
   if(!notExecuted)throw fail(error.message);
   throw fail(error.message);
  }
  const latest=current.turns?.[0];
  if(action==='compact'&&latest?.id&&latest.id!==snapshot.turns?.[0]?.id&&(!notExecuted||latest.items?.some(item=>item.type==='contextCompaction'))&&isExpectedCompact(current,latest.id))return reconciled({compactionTurnId:latest.id});
  if(!notExecuted)throw fail(error.message);
  if(action==='resume'){
   if(!['paused','blocked'].includes(beforeGoal?.status)||['control_goal_missing','control_goal_changed','control_original_goal_changed','control_goal_state_changed'].includes(error.message))throw fail(error.message);
   const turnId=snapshot.turns?.[0]?.id;
   const verifyResume=(source,target)=>{
    // Only the verified service retry may fall back from a failed systemError turn.
    if(source?.thread?.status?.type==='systemError'&&
       (!options.exceptionSourceFingerprint||sourceFingerprint(source)!==options.exceptionSourceFingerprint)){
     throw fail('control_fallback_target_changed');
    }
    if(!sameGoal(beforeGoal,target)||target.status!==beforeGoal.status||source?.thread?.id!==id||
       source.thread.model!==snapshot.thread.model||source.thread.reasoningEffort!==snapshot.thread.reasoningEffort||
       !turnId||source.turns?.[0]?.id!==turnId||source.evidence&&source.evidence.completeness!=='complete'||
       source.thread.status?.type==='active'&&!(isExpectedCompact(snapshot,turnId)&&isExpectedCompact(source,turnId))){
     throw fail('control_fallback_target_changed');
    }
   };
   verifyResume(current,goal);
   deps.log({event:'control_fallback',action,id,channel:'desktop',reason:error.message});
   // Navigation and UI readiness can outlive the original check. Recheck before every Invoke.
   return run('desktop',async()=>{
    let source,target;
    try{source=await deps.read(id);target=await deps.goal(id);}
    catch(readError){throw fail('control_reconciliation_unavailable',readError.message);}
    verifyResume(source,target);
   });
  }
  if(action!=='compact'||latest?.id!==snapshot.turns?.[0]?.id||current.thread.status?.type==='active')throw fail('control_fallback_target_changed');
  deps.log({event:'control_fallback',action,id,channel:'desktop',reason:error.message});
  return run('desktop');
 }
}
module.exports={executeWithFallback};
