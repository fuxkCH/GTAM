// Runs only inside the newly created private profile from native-recovery.cjs.
const fs=require('node:fs'),path=require('node:path'),readline=require('node:readline'),{DatabaseSync}=require('node:sqlite');
const {findControlOwner}=require('../../lib/control-owner.cjs'),{connectControl}=require('../../lib/control-client.cjs'),control=require('../../lib/control-command.cjs'),{executeWithFallback}=require('../../lib/control-route.cjs');
const {Recovery,defaults,readJson,hash}=require('../../lib/recovery.cjs'),{observeCompact}=require('../../lib/compact-observation.cjs'),{waitForIdle}=require('../../lib/thread-events.cjs');
const {buildPrompt,answerOf,checkAnswer,readTestTranscript,verifyTestTranscript,runGoalTest}=require('../../lib/goal-test.cjs'),{appendRecord,findRecord}=require('../../lib/test-records.cjs'),{AppClient}=require('../../lib/app-client.cjs');
const home=fs.realpathSync(process.env.CODEX_HOME),data=process.env.COMPACT_TRIGGER_DATA,settings={...defaults,...require('../../config.defaults.json'),enabled:true,triggerPatterns:['source_ready'],compactObservationSeconds:30},records=path.resolve(__dirname,'../evidence/native-recovery-records');
const newline=String.fromCharCode(10);let client,sourceInfo;const calls=[];
readline.createInterface({input:process.stdin,crlfDelay:Infinity}).on('line',line=>{
 const message=JSON.parse(line);if(message.id==null)return;const result=message.method==='initialize'?{protocolVersion:message.params.protocolVersion,capabilities:{tools:{}},serverInfo:{name:'compact_native_recovery_probe',version:'0.10.0'}}:message.method==='tools/list'?{tools:[]}:{};process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:message.id,result})+newline);
});
function goal(id){const db=new DatabaseSync(path.join(home,'goals_1.sqlite'),{readOnly:true});try{return db.prepare('SELECT goal_id,objective,status,token_budget,tokens_used,time_used_seconds FROM thread_goals WHERE thread_id=?').get(id)||null;}finally{db.close();}}
async function read(id){
 const thread=(await client.request('thread/read',{threadId:id,includeTurns:true})).thread,raw=readTestTranscript(id,home),lines=raw.split(/\r?\n/);lines.pop();
 const context=lines.map(line=>JSON.parse(line)).findLast(row=>row.type==='turn_context')?.payload,model=context?.model,effort=context?.effort??context?.reasoning_effort;
 if(!model||!effort)throw new Error('probe_model_context_unavailable');
 return {thread:{...thread,model,reasoningEffort:effort},turns:[...(thread.turns||[])].reverse(),page:{hasMore:false}};
}
async function waitFile(file){let watcher,timer;try{return await new Promise((resolve,reject)=>{const read=()=>{try{resolve(JSON.parse(fs.readFileSync(file,'utf8')));}catch{}};watcher=fs.watch(home,read);timer=setTimeout(()=>reject(new Error('probe_source_timeout')),settings.goalTest.timeoutSeconds*1000);read();});}finally{watcher?.close();clearTimeout(timer);}}
async function gate(target,testSettings,{onCreated}){
 const model=target.thread.model,effort=target.thread.reasoningEffort,prompt=buildPrompt(testSettings),startedAt=new Date().toISOString();
 const created=await client.request('thread/start',{ephemeral:false,cwd:sourceInfo.cwd,model,approvalPolicy:'never',sandbox:'read-only',baseInstructions:'This is an independent reasoning test. Do not use tools, files, history, or web access.',config:{model_reasoning_effort:effort}}),id=created.thread.id;
 appendRecord({type:'created',at:startedAt,threadId:id,sourceThreadId:target.thread.id,model,reasoningEffort:effort,createdBy:'compact-native-isolated-research',isolatedProfile:true},records);
 await onCreated({threadId:id,startedAt});calls.push({event:'independent_test_started',threadId:id,model,effort,at:startedAt});
 // A queued turn may still report idle immediately after turn/start. Wait for its exact completion event.
 const completed=new Map();let sent,finish,timer;
 const notified=message=>{if(message.method==='turn/completed'){const turn=message.params.turn;completed.set(turn.id,turn);if(turn.id===sent?.turn.id)finish?.();}};client.events.on('notification',notified);
 try{sent=await client.request('turn/start',{threadId:id,model,effort,input:[{type:'text',text:prompt}]});if(!completed.has(sent.turn.id))await new Promise((resolve,reject)=>{finish=resolve;timer=setTimeout(()=>reject(new Error('independent_turn_timeout')),testSettings.timeoutSeconds*1000);});}finally{clearTimeout(timer);client.events.off('notification',notified);}
 const snapshot=await read(id),turn=snapshot.turns[0],messages=(turn?.items||[]).filter(item=>item.type==='agentMessage'),reply=(messages.filter(item=>item.phase==='final').at(-1)||messages.at(-1))?.text||'',raw=readTestTranscript(id,home),transcript=verifyTestTranscript(raw,id,sent.turn.id);
 let reason=transcript.reason;
 if(snapshot.turns.length!==1||turn?.status!=='completed'||turn.id!==sent.turn.id)reason='test_not_fresh';
 else if(snapshot.thread.model!==model||snapshot.thread.reasoningEffort!==effort)reason='test_model_mismatch';
 else if(!checkAnswer(reply,testSettings.expectedAnswer))reason='test_answer_incorrect';
 else if(goal(id))reason='test_has_goal';
 const rawResponseItems=raw.trim().split(/\r?\n/).map(line=>JSON.parse(line)).filter(row=>row.type==='response_item').map(row=>({type:row.payload?.type,role:row.payload?.role,name:row.payload?.name,namespace:row.payload?.namespace}));
 const result={passed:!reason,reason,threadId:id,turnId:turn?.id,model,reasoningEffort:effort,answer:answerOf(reply),rawResponseItems,...transcript};
 const finishedAt=new Date().toISOString();appendRecord({type:'test',at:finishedAt,startedAt,finishedAt,threadId:id,sourceThreadId:target.thread.id,model,reasoningEffort:effort,result,isolatedProfile:true},records);calls.push({event:'independent_test_finished',at:finishedAt,...result});return result;
}
(async()=>{
 // Startup inventory may start MCP before Desktop replaces its bootstrap server.
 // Do not claim the probe until the controller supplies its exact fresh source.
 sourceInfo=await waitFile(path.join(home,'recovery-source.json'));
 try{fs.writeFileSync(path.join(home,'probe-worker-claim.json'),JSON.stringify({pid:process.pid}),{flag:'wx'});}catch(error){if(error.code==='EEXIST')return;throw error;}
 const owner=await findControlOwner({home,timeoutMs:15000});client=await connectControl({...owner,timeoutMs:15000});
 const app=process.env.CODEX_APP_TOOLS_PIPE_PATH?new AppClient(sourceInfo.threadId,{timeoutMs:15000}):null;
 fs.writeFileSync(path.join(home,'worker-ready.json'),JSON.stringify({pid:process.pid,serverPid:owner.serverPid,gatewayPid:owner.gatewayPid,appToolsPipeAvailable:!!app}));
 if(app){const snapshot=await app.call('read_thread',{threadId:sourceInfo.threadId,turnLimit:1,itemLimit:1,maxOutputCharsPerItem:0});if(snapshot.thread.id!==sourceInfo.threadId)throw new Error('app_tools_source_mismatch');calls.push({event:'app_tools_exact_source_read',threadId:snapshot.thread.id});}
 const productionGate=async(target,config,options)=>{const result=await runGoalTest(app,target,config,{...options,readTranscript:id=>readTestTranscript(id,home),record:event=>appendRecord({...event,isolatedProfile:true},records),loadRecord:(id,context)=>findRecord(id,context,records)});calls.push({event:'production_independent_test_finished',at:new Date().toISOString(),...result});return result;};
 const deps={read,goal,log:value=>calls.push({at:new Date().toISOString(),...value}),wait:(id,timeoutMs)=>waitForIdle(read,id,{root:home,timeoutMs}),goalTest:app?productionGate:gate,
  observeCompact:(id,interruption,config,options)=>observeCompact(read,id,interruption,config,{...options,root:home})};
 const routes={read,goal,log:deps.log,native:(snapshot,config,action,options)=>control.command(deps,home,snapshot,config,action,options),desktop:async()=>{throw new Error('unexpected_desktop_fallback');}};
 deps.compact=(snapshot,config,options)=>executeWithFallback(routes,snapshot,config,'compact',options);deps.resume=(snapshot,config,options)=>executeWithFallback(routes,snapshot,config,'resume',options);
 const before=goal(sourceInfo.threadId),engine=new Recovery(settings,data,deps),result=await engine.scanOne(sourceInfo.threadId),state=readJson(path.join(data,'state',hash(sourceInfo.threadId+newline+sourceInfo.turnId)+'.json'));
 fs.writeFileSync(path.join(home,'recovery-result.json'),JSON.stringify({result,state,before,after:goal(sourceInfo.threadId),calls,workerPid:process.pid}));
})().catch(error=>fs.writeFileSync(path.join(home,'recovery-result.json'),JSON.stringify({error:error.message,calls,workerPid:process.pid}))).finally(async()=>{await client?.close();});
