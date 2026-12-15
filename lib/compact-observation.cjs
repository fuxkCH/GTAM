const {waitForThreadState,scheduleTimeout}=require("./thread-events.cjs");
function isExpectedCompact(snapshot,turnId) {
 const turn=snapshot?.turns?.[0];
 return snapshot?.thread?.status?.type!=="systemError" && turn?.id===turnId && !turn.error && !["failed","interrupted"].includes(turn.status) && !(turn.items||[]).some(item=>item.type==="userMessage") && ((turn.items||[]).some(item=>item.type==="contextCompaction") || turn.status==="inProgress" && !(turn.items||[]).length && snapshot.thread.status?.type==="active");
}
async function observeCompact(read,id,interruptionId,settings,{wait=waitForThreadState,waitWindow,root,onStarted=()=>{}}={}) {
 const newer=snapshot=>snapshot.thread.id!==id || !!snapshot.turns?.[0] && snapshot.turns[0].id!==interruptionId;
 let snapshot=await read(id);
 if(!newer(snapshot)){await wait(read,id,{root,timeoutMs:settings.uiTimeoutSeconds*1000,predicate:newer});snapshot=await read(id);}
 const turn=snapshot.turns?.[0];
 if(snapshot.thread.id!==id)return {status:"changed",reason:"source_session_mismatch"};
 if(!turn || turn.id===interruptionId)return {status:"compact_unconfirmed",reason:"compact_not_started"};
 if(turn.error || turn.status==="failed")return {status:"compact_failed",reason:turn.error?.message||"compact_failed"};
 if(!isExpectedCompact(snapshot,turn.id))return {status:"changed",reason:"compact_turn_changed"};
 const started=await onStarted({snapshot,compactionTurnId:turn.id,compactStartedAt:new Date().toISOString()});
 const controller=new AbortController();let cancelTimer;
 try {
  const guard=wait(read,id,{root,timeoutMs:null,signal:controller.signal,predicate:value=>value.thread.id!==id || !isExpectedCompact(value,turn.id)});
  const window=waitWindow?waitWindow(settings.compactObservationSeconds*1000):new Promise(resolve=>cancelTimer=scheduleTimeout(resolve,Math.ceil(settings.compactObservationSeconds*1000)));
  // Thirty seconds is a minimum, not an end to monitoring. Keep the error
  // subscription alive until the independent test has also finished.
  await Promise.race([Promise.all([window,started?.completion]),guard.then(changed=>changed?undefined:new Promise(()=>{}))]);
 } finally {cancelTimer?.();controller.abort();}
 snapshot=await read(id);
 if(snapshot.thread.id!==id || snapshot.turns?.[0]?.id!==turn.id)return {status:"changed",reason:"compact_turn_changed"};
 if(snapshot.turns[0].error || ["failed","interrupted"].includes(snapshot.turns[0].status))return {status:"compact_failed",reason:snapshot.turns[0].error?.message||"compact_failed"};
 if(!isExpectedCompact(snapshot,turn.id))return {status:"changed",reason:"compact_turn_changed"};
 return {status:"healthy",snapshot,compactionTurnId:turn.id,observedSeconds:settings.compactObservationSeconds};
}
module.exports={observeCompact,isExpectedCompact};
