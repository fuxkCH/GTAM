const {createHash}=require('node:crypto');
const digest=value=>createHash('sha256').update(value).digest('hex');
function completedDesktopGoal(raw,id,before){
 let rows;try{rows=raw.trim().split(/\r?\n/).map(JSON.parse);}catch{return;}
 if(rows.find(row=>row.type==='session_meta')?.payload?.id!==id)return;
 const updates=rows.filter(row=>row.payload?.type==='thread_goal_updated'&&row.payload.threadId===id),paused=updates.findLast(row=>row.payload.goal?.status==='paused')?.payload.goal,active=updates.at(-1)?.payload.goal;
 if(!paused||active?.status!=='active'||paused.createdAt!==active.createdAt)return;
 for(const goal of [paused,active])if(goal.threadId!==id||goal.objective!==before.objective||goal.tokenBudget!==before.token_budget)return;
 const start=rows.findLastIndex(row=>row.payload?.type==='task_started'),tail=rows.slice(start),turnId=rows[start]?.payload.turn_id;
 if(start<rows.indexOf(updates.at(-1))||!tail.some(row=>row.payload?.type==='task_complete'&&row.payload.turn_id===turnId))return;
 const call=tail.find(row=>row.payload?.type==='custom_tool_call'&&row.payload.name==='exec'&&/tools\.update_goal\(\{\s*status\s*:\s*["']complete["']\s*\}\)/u.test(row.payload.input||''))?.payload;
 if(!call)return;
 const output=tail.find(row=>row.payload?.type==='custom_tool_call_output'&&row.payload.call_id===call.call_id)?.payload.output;
 const receipt=Array.isArray(output)?output.map(item=>{try{return JSON.parse(item.text);}catch{}}).find(item=>item?.goal?.status==='complete'):null,goal=receipt?.goal;
 if(!goal||goal.threadId!==id||goal.createdAt!==active.createdAt||goal.objective!==before.objective||goal.tokenBudget!==before.token_budget||!Number.isFinite(goal.tokensUsed)||!Number.isFinite(goal.timeUsedSeconds)||goal.tokensUsed<before.tokens_used||goal.timeUsedSeconds<before.time_used_seconds)return;
 const final=tail.findLast(row=>row.payload?.type==='message'&&row.payload.role==='assistant'&&['final','final_answer'].includes(row.payload.phase))?.payload.content?.map(item=>item.text||'').join('');
 if(!final?.includes('goal_resume_ok'))return;
 return {goal,turnId,callId:call.call_id,finalReplyHash:digest(final),transcriptHash:digest(raw)};
}
module.exports={completedDesktopGoal};
