const test=require('node:test'),assert=require('node:assert/strict'),{completedDesktopGoal}=require('./research/recovery-completion.cjs');
const before={goal_id:'original-goal',objective:'diagnostic',status:'paused',token_budget:4096,tokens_used:3,time_used_seconds:2},id='owned-source',turn='resumed-turn';
function rows(){const goal={threadId:id,objective:before.objective,tokenBudget:4096,tokensUsed:3,timeUsedSeconds:2,createdAt:123};return [
 {type:'session_meta',payload:{id}},
 {type:'event_msg',payload:{type:'thread_goal_updated',threadId:id,goal:{...goal,status:'paused'}}},
 {type:'event_msg',payload:{type:'thread_goal_updated',threadId:id,goal:{...goal,status:'active'}}},
 {type:'event_msg',payload:{type:'task_started',turn_id:turn}},
 {type:'response_item',payload:{type:'custom_tool_call',name:'exec',call_id:'complete-call',input:'const result = await tools.update_goal({status:"complete"}); text(result);'}},
 {type:'response_item',payload:{type:'custom_tool_call_output',call_id:'complete-call',output:[{type:'input_text',text:JSON.stringify({goal:{...goal,status:'complete',timeUsedSeconds:9}})}]}},
 {type:'response_item',payload:{type:'message',role:'assistant',phase:'final_answer',content:[{text:'goal_resume_ok\nGoal complete.'}]}},
 {type:'event_msg',payload:{type:'task_complete',turn_id:turn}}
 ];}
const encoded=items=>items.map(JSON.stringify).join('\n');
test('Desktop completion uses the exact tool receipt and final resumed turn after Goal row removal',()=>{const result=completedDesktopGoal(encoded(rows()),id,before);assert.equal(result.goal.status,'complete');assert.equal(result.goal.timeUsedSeconds,9);assert.equal(result.turnId,turn);assert.equal(result.callId,'complete-call');assert.equal(result.finalReplyHash.length,64);});
test('A literal completion reply alone or a tool result from another call cannot prove Goal completion',()=>{const items=rows();items.splice(5,1);assert.equal(completedDesktopGoal(encoded(items),id,before),undefined);const changed=rows();changed[5].payload.call_id='other-call';assert.equal(completedDesktopGoal(encoded(changed),id,before),undefined);});
test('Desktop completion rejects replacement Goals, other chats, budgets and usage rollback',()=>{for(const patch of [{threadId:'business'},{objective:'replacement'},{tokenBudget:8192},{createdAt:124},{tokensUsed:0},{timeUsedSeconds:0},{tokensUsed:undefined},{timeUsedSeconds:null}]){const items=rows(),receipt=JSON.parse(items[5].payload.output[0].text);Object.assign(receipt.goal,patch);items[5].payload.output[0].text=JSON.stringify(receipt);assert.equal(completedDesktopGoal(encoded(items),id,before),undefined);}});
test('An unfinished resumed turn, earlier commentary or partial transcript cannot prove completion',()=>{let items=rows();items.pop();assert.equal(completedDesktopGoal(encoded(items),id,before),undefined);items=rows();items[6].payload.phase='commentary';assert.equal(completedDesktopGoal(encoded(items),id,before),undefined);assert.equal(completedDesktopGoal(encoded(rows())+'\n{',id,before),undefined);});
