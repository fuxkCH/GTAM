const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),os=require('node:os'),{DatabaseSync}=require('node:sqlite');
const parent=fs.realpathSync(os.tmpdir()),root=fs.mkdtempSync(path.join(parent,'compact-runtime-control-')),oldHome=process.env.CODEX_HOME,oldData=process.env.COMPACT_TRIGGER_DATA;
process.env.CODEX_HOME=root;process.env.COMPACT_TRIGGER_DATA=root;
const {createRuntime}=require('../lib/runtime.cjs'),control=require('../lib/control-command.cjs'),desktop=require('../lib/desktop.cjs'),{defaults}=require('./fixtures/recovery-config.cjs');
const indexFile=path.join(root,'state_5.sqlite');
function resetIndex(){const index=new DatabaseSync(indexFile);try{index.exec("DROP TABLE IF EXISTS threads;CREATE TABLE threads (id TEXT,cwd TEXT,rollout_path TEXT,archived INTEGER,attached_thread_parent_id TEXT,source TEXT,thread_source TEXT)");index.prepare('INSERT INTO threads (id,archived) VALUES (?,0)').run('target');}finally{index.close();}}
const db=new DatabaseSync(path.join(root,'goals_1.sqlite'));
db.exec('CREATE TABLE thread_goals (thread_id TEXT, goal_id TEXT, objective TEXT, status TEXT, token_budget INTEGER, tokens_used INTEGER, time_used_seconds INTEGER)');
test.after(()=>{db.close();if(oldHome===undefined)delete process.env.CODEX_HOME;else process.env.CODEX_HOME=oldHome;if(oldData===undefined)delete process.env.COMPACT_TRIGGER_DATA;else process.env.COMPACT_TRIGGER_DATA=oldData;assert.equal(path.dirname(fs.realpathSync(root)),parent);assert.equal(fs.lstatSync(root).isSymbolicLink(),false);fs.rmSync(root,{recursive:true,force:true});});
function fixture(t){
 resetIndex();
 for(const directory of ['state','pending','tasks','inspection'])fs.rmSync(path.join(root,directory),{recursive:true,force:true});
 db.exec('DELETE FROM thread_goals');db.prepare('INSERT INTO thread_goals VALUES (?,?,?,?,?,?,?)').run('target','original-goal','Original objective','blocked',null,10,2);
 const settings={...defaults,enabled:true},runtime=createRuntime('caller',settings),calls=[],acquireModelTestLease=runtime.deps.acquireModelTestLease;runtime.deps.config=()=>settings;runtime.deps.acquireSessionLease=async()=>({release:async()=>true});runtime.deps.acquireModelTestLease=async()=>({release:async()=>true});
 const snapshot={thread:{id:'target',model:'same-model',reasoningEffort:'max',status:{type:'idle'}},turns:[{id:'failed-turn',status:'failed',completedAt:Date.now(),items:[]}]};
 runtime.app.call=async(method,params)=>{assert.equal(method,'read_thread');assert.equal(params.threadId,'target');return structuredClone(snapshot);};
 const originalControl=control.command,originalDesktop=desktop.command;t.after(()=>{control.command=originalControl;desktop.command=originalDesktop;});
 desktop.command=async()=>{throw new Error('Unexpected desktop action');};return {settings,runtime,snapshot,calls,originalDesktop,goal:runtime.goal('target'),acquireModelTestLease};
}
test('the runtime actually chooses native first and forwards the durable Compact boundary',async t=>{
 const f=fixture(t);control.command=async(deps,home,snapshot,settings,action,options)=>{assert.equal(home,root);assert.equal(action,'compact');assert.equal(snapshot.thread.id,'target');assert.deepEqual(options.expectedGoal,f.goal);await options.onCommandAttempt();return {commandAttempted:true};};
 const receipt=await f.runtime.deps.compact(f.snapshot,f.settings,{expectedGoal:f.goal,onCommandAttempt:info=>f.calls.push(info)});assert.equal(receipt.channel,'native');assert.deepEqual(f.calls,[{channel:'native'}]);
});
test('scan inspection exposes unreadable source evidence and the next scan rereads before recovery',async t=>{
 const f=fixture(t);let unavailable=true,compacts=0;f.snapshot.turns[0].error={message:defaults.triggerPatterns[0]};f.runtime.deps.report=()=>{};f.runtime.deps.validateGoalTestResult=()=>true;
 f.runtime.app.call=async method=>{if(method==='list_threads')return {threads:[{id:'target',status:{type:'idle'}}],nextCursor:null};if(unavailable)throw new Error('source_connection_lost');return structuredClone(f.snapshot);};
 const inspected=await f.runtime.scan({inspect:true});assert.equal(inspected[0]?.status,'evidence_pending');assert.equal(inspected[0].reason,'source_connection_lost');assert.equal((await f.runtime.scan())[0].status,'evidence_pending');assert.equal(compacts,0);
 unavailable=false;f.runtime.deps.observeCompact=undefined;f.runtime.deps.wait=async()=>{};f.runtime.deps.compact=async()=>{compacts++;f.snapshot.turns.unshift({id:'reread-compact',status:'completed',completedAt:Date.now(),items:[{type:'contextCompaction'}]});};f.runtime.deps.goalTest=async()=>({passed:true});f.runtime.deps.resume=async()=>db.prepare('UPDATE thread_goals SET status=? WHERE thread_id=?').run('active','target');
 assert.equal((await f.runtime.scan())[0].status,'recovered');assert.equal(compacts,1);assert.equal(f.runtime.goal('target').goal_id,'original-goal');
});
test('the actual runtime scan applies notify policy and writes the project record without model or desktop actions',async t=>{
 const f=fixture(t),{normaliseConfig}=require('../lib/config.cjs'),{recordProjectFailure}=require('../lib/project-failure-record.cjs'),{publishStatus}=require('../lib/recovery-status.cjs'),notifications=[];Object.assign(f.settings,normaliseConfig({configSchemaVersion:2,enabled:true,exceptionPolicies:{auth:{enabled:true}}}));f.runtime.engine.config=f.settings;const project=fs.mkdtempSync(path.join(root,'notify-project-'));fs.mkdirSync(path.join(project,'.git'));f.snapshot.thread.cwd=project;f.snapshot.thread.hostId='local';f.snapshot.turns[0].error={code:'invalid_api_key',message:f.settings.triggerPatterns[0]};
 f.runtime.app.call=async method=>method==='list_threads'?{threads:[{id:'target',status:{type:'idle'}}],nextCursor:null}:structuredClone(f.snapshot);f.runtime.deps.report=(state,thread)=>{const record=recordProjectFailure(state,thread);publishStatus({...state,projectFailureRecord:record?.file},project,{notify:event=>notifications.push(event)});};f.runtime.deps.compact=f.runtime.deps.goalTest=f.runtime.deps.resume=async()=>{throw new Error('notify must not act');};
 assert.equal((await f.runtime.scan())[0].status,'notified');assert.equal(notifications.length,1);assert.match(fs.readFileSync(path.join(project,'Goal恢复失败记录.md'),'utf8'),/策略仅通知/u);assert.equal(f.runtime.goal('target').goal_id,'original-goal');assert.equal(f.runtime.goal('target').status,'blocked');assert.deepEqual(await f.runtime.scan(),[]);assert.equal(notifications.length,1);
});
test('scan inspection excludes disabled stronger policies and surfaces indeterminate matching',async t=>{
 const f=fixture(t),{normaliseConfig}=require('../lib/config.cjs');Object.assign(f.settings,normaliseConfig({configSchemaVersion:2,enabled:true}));f.runtime.engine.config=f.settings;f.snapshot.turns[0].error={code:'invalid_api_key',message:f.settings.triggerPatterns[0]};f.runtime.app.call=async method=>method==='list_threads'?{threads:[{id:'target',status:{type:'idle'}}],nextCursor:null}:structuredClone(f.snapshot);assert.deepEqual(await f.runtime.scan({inspect:true}),[]);f.settings.exceptionPolicies.auth.matchMode='regex';f.settings.exceptionPolicies.auth.triggerPatterns=['['];delete f.snapshot.turns[0].error.code;const result=await f.runtime.scan({inspect:true});assert.equal(result[0].status,'evidence_pending');assert.equal(result[0].reason,'regex_invalid');
});
test('the runtime Goal inspection scans active Goals, pauses on a valid wrong answer, then resumes only its own pause',async t=>{
 const f=fixture(t),{normaliseConfig}=require('../lib/config.cjs');Object.assign(f.settings,normaliseConfig({configSchemaVersion:2,enabled:true,goalInspection:{enabled:true}}));f.runtime.engine.config=f.settings;db.prepare('UPDATE thread_goals SET status=? WHERE thread_id=?').run('active','target');
 f.snapshot.thread.status.type='active';f.runtime.app.call=async method=>method==='list_threads'?{threads:[{id:'target',status:{type:'active'}}],nextCursor:null}:structuredClone(f.snapshot);
 f.runtime.deps.validateGoalTestResult=()=>true;f.runtime.deps.goalControlAvailable=async()=>true;let answers=[false,true],tests=0,pauses=0,resumes=0;f.runtime.deps.goalTest=async()=>{tests++;return {passed:answers.shift(),validity:'valid',outcome:answers.length===0?'pass':'fail',reason:answers.length===0?undefined:'test_answer_incorrect',lifecycle:'completed',threadId:'inspection-test-'+tests};};
 f.runtime.deps.pauseGoal=async(_snapshot,_settings,options)=>{pauses++;await options.onCommandAttempt?.({channel:'fixture'});db.prepare('UPDATE thread_goals SET status=? WHERE thread_id=?').run('paused','target');return {confirmed:true,goalId:'original-goal',channel:'fixture'};};
 f.runtime.deps.resumeGoal=async(_snapshot,_settings,options)=>{resumes++;await options.onCommandAttempt?.({channel:'fixture'});db.prepare('UPDATE thread_goals SET status=? WHERE thread_id=?').run('active','target');return {confirmed:true,goalId:'original-goal',channel:'fixture'};};
 const first=await f.runtime.inspect();assert.equal(first[0].status,'paused_owned',JSON.stringify(first));assert.equal(f.runtime.goal('target').status,'paused');
 const second=await f.runtime.inspect();assert.equal(second[0].status,'recovered');assert.equal(f.runtime.goal('target').status,'active');assert.equal(tests,2);assert.equal(pauses,1);assert.equal(resumes,1);
});
test('inspection requires native pause and resumes a GTAM-owned pause over desktop when disconnected',async t=>{
 const f=fixture(t),{normaliseConfig}=require('../lib/config.cjs');Object.assign(f.settings,normaliseConfig({configSchemaVersion:2,enabled:true,goalInspection:{enabled:true}}));f.runtime.engine.config=f.settings;db.prepare('UPDATE thread_goals SET status=? WHERE thread_id=?').run('active','target');
 f.snapshot.thread.status.type='active';f.runtime.app.call=async method=>method==='list_threads'?{threads:[{id:'target',status:{type:'active'}}],nextCursor:null}:structuredClone(f.snapshot);f.runtime.deps.report=()=>{};f.runtime.deps.validateGoalTestResult=()=>true;
 let tests=0;f.runtime.deps.goalTest=async()=>{tests++;return {passed:false,validity:'valid',outcome:'fail',reason:'test_answer_incorrect',lifecycle:'completed',threadId:'unavailable-control-test'};};
 const deferred=(await f.runtime.inspect())[0];assert.equal(deferred.status,'deferred');assert.equal(deferred.reason,'native_goal_control_unavailable');assert.equal(tests,0);assert.equal(f.runtime.goal('target').status,'active');
 const available=f.runtime.deps.goalControlAvailable;
 f.runtime.deps.goalControlAvailable=async()=>true;
 f.runtime.deps.pauseGoal=async(_snapshot,_settings,options)=>{await options.onCommandAttempt?.({channel:'fixture'});db.prepare('UPDATE thread_goals SET status=? WHERE thread_id=?').run('paused','target');return {confirmed:true,goalId:'original-goal',channel:'fixture'};};
 assert.equal((await f.runtime.inspect())[0].status,'paused_owned');assert.equal(tests,1);assert.equal(f.runtime.goal('target').status,'paused');
 f.runtime.deps.goalControlAvailable=available;f.snapshot.thread.status.type='idle';
 f.runtime.deps.goalTest=async()=>{tests++;return {passed:true,validity:'valid',outcome:'pass',lifecycle:'completed',threadId:'available-resume-test'};};
 control.command=async()=>{throw Object.assign(new Error('control_owner_unavailable'),{delivery:'not_sent'});};
 desktop.command=async(_app,_snapshot,_settings,action,options)=>{
  assert.equal(action,'resume');await options.onCommandAttempt();
  db.prepare('UPDATE thread_goals SET status=? WHERE thread_id=?').run('active','target');
  return {commandAttempted:true};
 };
 assert.equal((await f.runtime.inspect())[0].status,'recovered');assert.equal(tests,2);assert.equal(f.runtime.goal('target').status,'active');
});

for(const error of [{code:'ECONNRESET',message:'Connection lost'},'stream disconnected before completion',{httpStatus:401},{httpStatus:403}])test('the actual runtime resumes network failures before IQ: '+JSON.stringify(error),async t=>{
 const f=fixture(t),{normaliseConfig}=require('../lib/config.cjs');Object.assign(f.settings,normaliseConfig({enabled:true,exceptionPolicies:{network:{enabled:true}}}));f.runtime.engine.config=f.settings;
 let now=Date.now();f.runtime.deps.now=()=>now;f.runtime.deps.report=()=>{};f.snapshot.thread.hostId='local';f.snapshot.turns[0].error=error;
 f.runtime.app.call=async method=>method==='list_threads'?{threads:[{id:'target',status:f.snapshot.thread.status}],nextCursor:null}:structuredClone(f.snapshot);
 control.command=async(deps,home,snapshot,settings,action,options)=>{assert.equal(action,'resume');await options.onCommandAttempt();f.calls.push('resume');db.prepare('UPDATE thread_goals SET status=?').run('active');f.snapshot.thread.status.type='active';return {confirmed:true,goalId:'original-goal'};};
 f.runtime.deps.goalTest=async(snapshot,settings,options)=>{f.calls.push('test');await options.onCreated({threadId:'answer'});return {passed:true,threadId:'answer'};};f.runtime.deps.validateGoalTestResult=()=>true;
 const first=(await f.runtime.scan())[0];assert.equal(first.status,'waiting_retry');assert.equal(Date.parse(first.nextAttemptAt),now+1000);now+=1000;
 assert.equal((await f.runtime.scan())[0].status,'connectivity_pending');assert.deepEqual(f.calls,['resume']);
 f.snapshot.turns.unshift({id:'model-connected',status:'inProgress',items:[{id:'reply',type:'agentMessage',text:'Working'}]});
 assert.equal((await f.runtime.scan())[0].status,'recovered');assert.deepEqual(f.calls,['resume','test']);assert.equal(f.runtime.goal('target').goal_id,'original-goal');
});
test('running-Goal inspection skips a Goal while its network connectivity is still pending',async t=>{
 const f=fixture(t),{normaliseConfig}=require('../lib/config.cjs');Object.assign(f.settings,normaliseConfig({enabled:true,exceptionPolicies:{network:{enabled:true}},goalInspection:{enabled:true}}));
 f.runtime.engine.config=f.settings;f.runtime.deps.report=()=>{};f.snapshot.thread.hostId='local';f.snapshot.turns[0].error={code:'ECONNRESET'};let now=Date.now();f.runtime.deps.now=()=>now;
 f.runtime.app.call=async method=>method==='list_threads'?{threads:[{id:'target',status:f.snapshot.thread.status}],nextCursor:null}:structuredClone(f.snapshot);
 control.command=async(deps,home,snapshot,settings,action,options)=>{await options.onCommandAttempt();db.prepare('UPDATE thread_goals SET status=?').run('active');f.snapshot.thread.status.type='active';return {confirmed:true,goalId:'original-goal'};};
 f.runtime.deps.goalTest=async()=>{throw new Error('IQ must wait for network connectivity');};
 await f.runtime.scan();now+=1000;assert.equal((await f.runtime.scan())[0].status,'connectivity_pending');
 assert.deepEqual(await f.runtime.inspect(),[]);
});

test('the native runtime leaves explicit authentication errors for the user without retrying',async t=>{
 const f=fixture(t),{normaliseConfig}=require('../lib/config.cjs');Object.assign(f.settings,normaliseConfig({enabled:true,exceptionPolicies:{auth:{enabled:true,action:'iq_resume'}}}));
 f.runtime.engine.config=f.settings;f.runtime.deps.report=()=>{};f.snapshot.thread.hostId='local';f.snapshot.turns[0].error={httpStatus:401,code:'invalid_api_key'};let now=Date.now();f.runtime.deps.now=()=>now;
 f.runtime.deps.goalTest=control.command=async()=>{throw new Error('explicit authentication failures require user action');};
 assert.equal((await f.runtime.engine.scanOne('target')).status,'notified');now+=f.settings.scanIntervalSeconds*1000;
 assert.equal((await f.runtime.engine.scanOne('target')).status,'duplicate');assert.deepEqual(f.calls,[]);
});
test('the actual runtime rejects an old passed cache with no committed sealed result',async t=>{
 const f=fixture(t),validate=f.runtime.deps.validateGoalTestResult;let tests=0,resumes=0;assert.equal(typeof validate,'function');
 for(const directory of ['state','pending','tasks'])fs.rmSync(path.join(root,directory),{recursive:true,force:true});f.snapshot.turns[0].error={message:defaults.triggerPatterns[0]};f.runtime.deps.report=()=>{};f.runtime.deps.observeCompact=undefined;f.runtime.deps.wait=async()=>{};
 f.runtime.deps.compact=async()=>f.snapshot.turns.unshift({id:'sealed-cache-compact',status:'completed',completedAt:Date.now(),items:[{type:'contextCompaction'}]});f.runtime.deps.goalTest=async()=>{tests++;return {passed:true,answer:'21'};};f.runtime.deps.resume=async()=>{resumes++;throw Object.assign(new Error('resume_button_not_unique'),{safeToRetry:true});};f.runtime.deps.validateGoalTestResult=()=>true;
 assert.equal((await f.runtime.engine.scanOne('target')).status,'deferred');f.runtime.deps.validateGoalTestResult=validate;const second=await f.runtime.engine.scanOne('target');assert.equal(second.status,'goal_test_failed');assert.equal(second.reason,'test_result_not_committed');assert.equal(tests,1);assert.equal(resumes,1);assert.equal(f.runtime.goal('target').status,'blocked');
});
test('the actual runtime rejects a fresh pass without its durable audit',async t=>{
 const f=fixture(t);for(const directory of ['state','pending','tasks'])fs.rmSync(path.join(root,directory),{recursive:true,force:true});f.snapshot.turns[0].error={message:defaults.triggerPatterns[0]};f.runtime.deps.report=()=>{};f.runtime.deps.observeCompact=undefined;f.runtime.deps.wait=async()=>{};
 f.runtime.deps.compact=async()=>f.snapshot.turns.unshift({id:'unaudited-compact',status:'completed',completedAt:Date.now(),items:[{type:'contextCompaction'}]});f.runtime.deps.goalTest=async()=>({passed:true,answer:'21'});f.runtime.deps.resume=async()=>{throw new Error('an unaudited result must not resume');};
 const result=await f.runtime.engine.scanOne('target');assert.equal(result.status,'goal_test_failed');assert.equal(result.reason,'test_result_not_committed');assert.equal(f.runtime.goal('target').status,'blocked');
});
for(const cleanupOutcome of ['deleted','owner_unavailable','unconfirmed'])test('the actual runtime accepts raw evidence and a durable sealed audit before resuming the original Goal: '+cleanupOutcome,async t=>{
 const f=fixture(t);for(const directory of ['state','pending','tasks'])fs.rmSync(path.join(root,directory),{recursive:true,force:true});f.snapshot.turns[0].error={message:defaults.triggerPatterns[0]};f.runtime.deps.report=()=>{};f.runtime.deps.observeCompact=undefined;f.runtime.deps.wait=async()=>{};
 f.snapshot.turns[0].id='audited-failure-'+cleanupOutcome;
 const testId='audited-test-'+cleanupOutcome,index=new DatabaseSync(path.join(root,'state_5.sqlite'));t.after(()=>index.close());let temporary,deleted=0,markedRead=0,resumes=0;
  const ownerControl=require('../lib/control-owner.cjs'),clientControl=require('../lib/control-client.cjs'),originalFind=ownerControl.findControlOwner,originalConnect=clientControl.connectControl;
  t.after(()=>{ownerControl.findControlOwner=originalFind;clientControl.connectControl=originalConnect;});
  ownerControl.findControlOwner=async()=>{
   if(cleanupOutcome==='owner_unavailable')throw new Error('control_owner_unavailable');
   return {serverPid:100,gatewayPid:99,nonce:'test-owner',socketPath:'isolated.sock',executable:'isolated.exe'};
  };
  clientControl.connectControl=async()=>({request:async(method,args,options)=>{
   assert.equal(method,'thread/delete');assert.deepEqual(args,{threadId:temporary.thread.id});await options.beforeSend();
   const saved=require('../lib/test-records.cjs').findRecord(args.threadId,{},root);assert.equal(saved.result.sealed,true);assert.equal(markedRead,1);
   if(cleanupOutcome==='deleted')index.prepare('DELETE FROM threads WHERE id=?').run(args.threadId);
   deleted++;return {};
  },close:async()=>{}});
 f.runtime.app.call=async(method,args)=>{
  if(method==='read_thread')return structuredClone(args.threadId==='target'?f.snapshot:temporary);
  if(method==='create_thread'){
   const id=testId,cwd=path.join(process.env.USERPROFILE,'Documents/Codex',args.target.directoryName),file=path.join(root,testId+'.jsonl'),reply='独立推理。\n最终答案：21';
   temporary={thread:{id,title:args.title,cwd,model:args.model,reasoningEffort:args.thinking,status:{type:'idle'}},turns:[{id:'audited-turn',status:'completed',items:[{type:'userMessage'},{type:'agentMessage',phase:'final',text:reply}]}]};
   const rows=[{type:'session_meta',payload:{id,cwd}},{type:'turn_context',payload:{turn_id:'audited-turn',model:args.model,effort:args.thinking}},{type:'event_msg',payload:{type:'task_started',turn_id:'audited-turn'}},{type:'response_item',payload:{type:'message',role:'user',content:[{type:'input_text',text:args.prompt}]}},{type:'response_item',payload:{type:'message',role:'assistant',phase:'final',content:[{type:'output_text',text:reply}]}},{type:'event_msg',payload:{type:'task_complete',turn_id:'audited-turn'}}];
   fs.writeFileSync(file,rows.map(row=>JSON.stringify(row)).join('\n')+'\n');index.prepare('INSERT INTO threads (id,cwd,rollout_path,attached_thread_parent_id,source,thread_source) VALUES (?,?,?,?,?,?)').run(id,cwd,file,null,'','');return {threadId:id,hostId:'local',projectlessOutputDirectory:path.join(cwd,'outputs')};
  }
  if(method==='set_thread_read_state'){assert.equal(args.threadId,temporary.thread.id);assert.equal(args.source,'codex');assert.equal(args.hostId,'local');assert.equal(args.read,true);markedRead++;return {threadId:args.threadId,read:true};}
  throw new Error('Unexpected app method: '+method);
 };
 f.runtime.deps.compact=async()=>f.snapshot.turns.unshift({id:'audited-compact',status:'completed',completedAt:Date.now(),items:[{type:'contextCompaction'}]});
 f.runtime.deps.resume=async()=>{resumes++;const saved=require('../lib/test-records.cjs').findRecord(testId,{},root);assert.equal(saved.result.sealed,true);assert.equal(f.runtime.deps.validateGoalTestResult(saved.result,f.snapshot,f.settings.goalTest),true);db.prepare('UPDATE thread_goals SET status=? WHERE thread_id=?').run('active','target');};
 const result=await f.runtime.engine.scanOne('target');
 assert.equal(result.status,'recovered',JSON.stringify({status:result.status,reason:result.reason}));
 assert.equal(resumes,1);
 assert.equal(markedRead,1);
 assert.equal(deleted,cleanupOutcome==='owner_unavailable'?0:1);
 assert.equal(f.runtime.goal('target').goal_id,'original-goal');
 assert.equal(require('../lib/test-records.cjs').findRecord(testId,{},root).deleted,cleanupOutcome==='deleted');
 const cleanup=require('../lib/test-records.cjs').readJournal(path.join(root,'model-tests.jsonl')).findLast(row=>row.threadId===testId&&row.type==='cleanup');
 assert.equal(cleanup.reason,{owner_unavailable:'control_owner_unavailable',unconfirmed:'test_delete_unconfirmed'}[cleanupOutcome]);
});
test('desktop fallback resumes the original Goal through the real executor without editing a draft',async t=>{
 const f=fixture(t),attempts=[],actions=[];
 Object.assign(f.snapshot.thread,{title:'Selected chat',draft:'Keep this draft',userInput:true,composerVisible:false});
 control.command=async()=>{throw Object.assign(new Error('control_owner_unavailable'),{delivery:'not_sent'});};
 const read=f.runtime.app.call;
 f.runtime.app.call=async(method,params)=>{
  if(method==='read_thread')return read(method,params);
  assert.equal(method,'navigate_to_codex_page');assert.equal(params.threadId,'target');actions.push('navigate');
 };
 desktop.command=f.originalDesktop;
 const receipt=await f.runtime.deps.resume(f.snapshot,f.settings,{
  expectedGoal:f.goal,onCommandAttempt:info=>attempts.push(info.channel),nativeImpl:async action=>{
   actions.push(action);
   if(action==='resume-goal')db.prepare('UPDATE thread_goals SET status=? WHERE thread_id=?').run('active','target');
   return {ok:true};
  }
 });
 assert.deepEqual(actions,['show','wait-main','navigate','wait-target','resume-goal']);
 assert.deepEqual(attempts,['desktop']);assert.equal(receipt.channel,'desktop');assert.equal(receipt.confirmed,true);
 assert.equal(receipt.goalId,f.goal.goal_id);assert.equal(f.snapshot.thread.draft,'Keep this draft');
});
test('the runtime cannot turn an unknown native Compact result into another desktop command',async t=>{
 const f=fixture(t);control.command=async()=>{throw Object.assign(new Error('response_lost'),{delivery:'unknown'});};await assert.rejects(f.runtime.deps.compact(f.snapshot,f.settings,{expectedGoal:f.goal}),error=>error.commandAttempted===true&&error.safeToRetry===false);assert.equal(f.runtime.goal('target').status,'blocked');
});
test('the real pending Stop-job scan route retries one wrong answer and resumes without compacting again',async t=>{
 const f=fixture(t),{writeJson,hash}=require('../lib/recovery.cjs');let attempts=0,compacts=0;
 f.runtime.deps.validateGoalTestResult=()=>true; // This routing fixture replaces the model and its audit boundary together.
 f.snapshot.turns[0].error={message:defaults.triggerPatterns[0]};
 writeJson(path.join(root,'pending',hash('target')+'.json'),{id:'target',stop:true,turnId:'failed-turn'});
 f.runtime.app.call=async(method)=>method==='list_threads'?{threads:[],nextCursor:null}:structuredClone(f.snapshot);
 f.runtime.deps.report=()=>{};
 f.runtime.deps.compact=async()=>{compacts++;f.snapshot.turns.unshift({id:'compact-turn',status:'completed',completedAt:Date.now(),items:[{type:'contextCompaction'}]});};
 f.runtime.deps.observeCompact=undefined;
 f.runtime.deps.goalTest=async()=>{attempts++;return {passed:attempts===2,reason:attempts===1?'test_answer_incorrect':undefined,answer:attempts===1?'29':'21'};};
 f.runtime.deps.resume=async()=>db.prepare('UPDATE thread_goals SET status=? WHERE thread_id=?').run('active','target');
 assert.equal((await f.runtime.scan())[0].status,'goal_test_failed');assert.equal(f.runtime.goal('target').status,'blocked');
 assert.equal((await f.runtime.scan())[0].status,'recovered');assert.equal(attempts,2);assert.equal(compacts,1);assert.equal(f.runtime.goal('target').goal_id,'original-goal');
});
test('a durable task record is a restart discovery source when the legacy pending file is absent',async t=>{
 const f=fixture(t),{createTask,taskFile,writeTask}=require('../lib/task-state.cjs');let compacts=0;
 f.runtime.deps.validateGoalTestResult=()=>true;
 fs.rmSync(path.join(root,'state'),{recursive:true,force:true});fs.rmSync(path.join(root,'pending'),{recursive:true,force:true});
 f.snapshot.turns[0].error={message:defaults.triggerPatterns[0]};
 writeTask(taskFile(root,'target\nfailed-turn'),createTask({jobKind:'exception_recovery',jobKey:'target\nfailed-turn',sourceThreadId:'target',interruptionId:'failed-turn'}));
 f.runtime.app.call=async(method)=>method==='list_threads'?{threads:[],nextCursor:null}:structuredClone(f.snapshot);f.runtime.deps.report=()=>{};
 f.runtime.deps.compact=async()=>{compacts++;f.snapshot.turns.unshift({id:'compact-turn',status:'completed',completedAt:Date.now(),items:[{type:'contextCompaction'}]});};f.runtime.deps.observeCompact=undefined;f.runtime.deps.goalTest=async()=>({passed:true,answer:'21'});f.runtime.deps.resume=async()=>db.prepare('UPDATE thread_goals SET status=? WHERE thread_id=?').run('active','target');
 const result=await f.runtime.scan();assert.equal(result[0].status,'recovered');assert.equal(compacts,1);assert.equal(require('../lib/task-state.cjs').readTask(taskFile(root,'target\nfailed-turn')).writerVersion,require('../.codex-plugin/plugin.json').version);
});
test('the runtime persists the project record before a status page or notification failure',t=>{
 const f=fixture(t),project=fs.mkdtempSync(path.join(root,'record-project-'));fs.mkdirSync(path.join(project,'.git'));
 const html=path.join(root,'恢复状态.html');fs.rmSync(html,{recursive:true,force:true});fs.mkdirSync(html);
 const state={id:'target',sourceTitle:'Project chat',sourceCwd:project,goalBefore:{goalId:'original-goal'},status:'goal_changed',updatedAt:'2026-12-07T02:04:06Z'};
 assert.throws(()=>f.runtime.deps.report(state,{id:'target',cwd:project,hostId:'local'}));
 assert.match(fs.readFileSync(path.join(project,'Goal恢复失败记录.md'),'utf8'),/原 Goal 的身份/u);fs.rmdirSync(html);
});
test('a failed project write remains visible in the status page without changing the Goal',t=>{
 const f=fixture(t),project=fs.mkdtempSync(path.join(root,'record-conflict-'));fs.mkdirSync(path.join(project,'.git'));const file=path.join(project,'Goal恢复失败记录.md');fs.writeFileSync(file,'User document');
 f.runtime.deps.report({id:'target',sourceCwd:project,goalBefore:{goalId:'original-goal'},status:'goal_changed',updatedAt:'2026-12-07T02:04:06Z'},{id:'target',cwd:project,hostId:'local'});
 assert.equal(fs.readFileSync(file,'utf8'),'User document');assert.match(fs.readFileSync(path.join(root,'恢复状态.html'),'utf8'),/project_record_not_owned/u);assert.equal(f.runtime.goal('target').status,'blocked');
});
test('native recovery and its pending model test leave the desktop lock available',async t=>{
 const f=fixture(t),lock=path.join(root,'desktop.lock');for(const directory of ['state','pending','tasks'])fs.rmSync(path.join(root,directory),{recursive:true,force:true});f.snapshot.turns[0].error={message:defaults.triggerPatterns[0]};f.runtime.deps.report=()=>{};
 f.runtime.deps.validateGoalTestResult=()=>true;
 control.command=async(deps,home,snapshot,settings,action)=>{assert.equal(fs.existsSync(lock),false);if(action==='compact')f.snapshot.turns.unshift({id:'short-lock-compact',status:'completed',completedAt:Date.now(),items:[{type:'contextCompaction'}]});else db.prepare('UPDATE thread_goals SET status=? WHERE thread_id=?').run('active','target');return {};};
 let finishTest,started;const testing=new Promise(resolve=>started=resolve);f.runtime.deps.observeCompact=async()=>{assert.equal(fs.existsSync(lock),false);return {status:'healthy',snapshot:structuredClone(f.snapshot),compactionTurnId:'short-lock-compact'};};f.runtime.deps.goalTest=()=>{started();return new Promise(resolve=>finishTest=resolve);};
 const result=f.runtime.engine.scanOne('target');await Promise.race([testing,result.then(value=>{throw new Error('test_not_started: '+JSON.stringify(value));})]);
 try{const release=require('../lib/recovery.cjs').acquireLock(lock);assert.ok(release);release();}finally{finishTest({passed:true,answer:'21'});}
 assert.equal((await result).status,'recovered');assert.equal(fs.existsSync(lock),false);
});
test('desktop fallback holds the shared lock only through its UI action and releases on failure',async t=>{
 const f=fixture(t),lock=path.join(root,'desktop.lock');control.command=async()=>{assert.equal(fs.existsSync(lock),false);throw Object.assign(new Error('owner_unavailable'),{delivery:'not_sent'});};
 desktop.command=async()=>{assert.equal(fs.existsSync(lock),true);throw Object.assign(new Error('draft_present'),{safeToRetry:true,commandAttempted:false});};
 await assert.rejects(f.runtime.deps.compact(f.snapshot,f.settings,{expectedGoal:f.goal}),/draft_present/u);assert.equal(fs.existsSync(lock),false);
});
test('a busy desktop cannot block native commands or allow an unlocked fallback',async t=>{
 const f=fixture(t),lock=path.join(root,'desktop.lock'),release=require('../lib/recovery.cjs').acquireLock(lock);assert.ok(release);t.after(release);
 control.command=async()=>({});assert.equal((await f.runtime.deps.compact(f.snapshot,f.settings,{expectedGoal:f.goal})).channel,'native');
 control.command=async()=>{throw Object.assign(new Error('owner_unavailable'),{delivery:'not_sent'});};
 await assert.rejects(f.runtime.deps.compact(f.snapshot,f.settings,{expectedGoal:f.goal}),error=>error.message==='desktop_busy'&&error.commandAttempted===false&&error.safeToRetry===true);assert.equal(fs.existsSync(lock),true);
});
test('the actual model slot remains occupied by a registered test after its worker lease is released',async t=>{
 const f=fixture(t),{appendRecord}=require('../lib/test-records.cjs'),{createHash}=require('node:crypto'),digest=value=>createHash('sha256').update(value).digest('hex'),{buildPrompt}=require('../lib/goal-test.cjs');
 const id='slot-pending',directoryName='compact-model-test-12345678-abc',cwd=path.join(process.env.USERPROFILE,'Documents/Codex',directoryName),context={sourceThreadId:'source-slot',callerThreadId:'caller',model:'same-model',reasoningEffort:'max',settingsHash:digest(JSON.stringify(f.settings.goalTest)),promptHash:digest(buildPrompt(f.settings.goalTest))},creation={...context,type:'created',at:new Date().toISOString(),threadId:id,createdBy:'compact-on-trigger',creation:{threadId:id,hostId:'local',directoryName,title:'Compact 插件临时模型测试',projectlessOutputDirectory:path.join(cwd,'outputs')}};
 appendRecord(creation,root);appendRecord({...context,type:'test',at:new Date().toISOString(),threadId:id,result:{passed:false,reason:'test_timeout',lifecycle:'timeout_unknown'}},root);
 const live={thread:{id,status:{type:'active'}},turns:[{id:'pending-turn',status:'inProgress'}]};let reads=0;f.runtime.app.call=async(method,args)=>{assert.equal(method,'read_thread');assert.equal(args.threadId,id);reads++;return structuredClone(live);};
 await assert.rejects(f.acquireModelTestLease({sourceThreadId:'another-source'}),/model_test_pending/u);assert.equal(reads,1);
 const own=await f.acquireModelTestLease({sourceThreadId:'source-slot',existing:creation.creation});assert.ok(own);assert.equal(reads,1);await own.release();
 const restarted=createRuntime('another-caller',f.settings);restarted.app.call=f.runtime.app.call;await assert.rejects(restarted.deps.acquireModelTestLease({sourceThreadId:'another-source'}),/model_test_pending/u);
 restarted.app.call=async()=>{throw new Error('read_disconnected');};await assert.rejects(restarted.deps.acquireModelTestLease({sourceThreadId:'another-source'}),/model_test_occupancy_unknown/u);
 live.thread.status.type='idle';live.turns[0].status='completed';restarted.app.call=f.runtime.app.call;const free=await restarted.deps.acquireModelTestLease({sourceThreadId:'another-source'});assert.ok(free);await free.release();
 const rows=fs.readFileSync(path.join(root,'model-tests.jsonl'),'utf8').trim().split(/\r?\n/u).map(line=>JSON.parse(line));assert.equal(rows.findLast(row=>row.threadId===id).lifecycle,'completed');assert.equal(require('../lib/test-records.cjs').pendingTestRecords(root).some(value=>value.threadId===id),false);
});
test('an unknown creation blocks its own replay while later requests can acquire the model slot after restart',async t=>{
 const f=fixture(t),{appendRecord}=require('../lib/test-records.cjs'),creationId='12345678-abcd-4000-8000-123456789abc';
 appendRecord({type:'creation_intent',at:new Date().toISOString(),creationId,requestKey:'unknown-request',createdBy:'compact-on-trigger',sourceThreadId:'source-unknown',callerThreadId:'caller',settingsHash:'settings',promptHash:'prompt',model:'model',reasoningEffort:'max',directoryName:'compact-model-test-12345678-abc',title:'Compact 插件临时模型测试'},root);
 f.runtime.app.call=async()=>{throw new Error('no guessed ID may be read or created');};await assert.rejects(f.acquireModelTestLease({sourceThreadId:'source-unknown',requestKey:'unknown-request'}),/model_test_creation_unknown/u);
 const restarted=createRuntime('another-scanner',f.settings);restarted.app.call=f.runtime.app.call;
 for(const request of [{sourceThreadId:'other-source',requestKey:'another-request'},{sourceThreadId:'source-unknown',requestKey:'next-request'},{sourceThreadId:'legacy-source'}]){
  const lease=await restarted.deps.acquireModelTestLease(request);assert.ok(lease);await lease.release();
 }
 const retry=await restarted.deps.acquireModelTestLease({sourceThreadId:'source-unknown',requestKey:'unknown-request',retryCreation:true});
 assert.equal(retry.retryCreation,true);await retry.release();
 assert.equal(require('../lib/test-records.cjs').pendingTestRecords(root).some(row=>row.intent?.creationId===creationId),true);
});
test('the real runtime reconciles a lost creation response and resumes the original Goal after IQ completion',async t=>{
 const f=fixture(t),{findRecord,pendingTestRecords}=require('../lib/test-records.cjs');
 for(const name of ['model-tests.jsonl','临时模型测试记录.md'])fs.rmSync(path.join(root,name),{force:true});const state=new DatabaseSync(path.join(root,'state_5.sqlite'));t.after(()=>state.close());
 const id='reconciled-test',file=path.join(root,'reconciled-test.jsonl');let rows,snapshot,creates=0,resumes=0;f.snapshot.turns[0].error={message:defaults.triggerPatterns[0]};f.runtime.deps.report=()=>{};f.runtime.deps.observeCompact=undefined;f.runtime.deps.wait=async()=>{};f.runtime.deps.acquireModelTestLease=f.acquireModelTestLease;
 f.runtime.deps.compact=async()=>f.snapshot.turns.unshift({id:'reconcile-compact',status:'completed',completedAt:Date.now(),items:[{type:'contextCompaction'}]});f.runtime.deps.resume=async()=>{resumes++;db.prepare('UPDATE thread_goals SET status=? WHERE thread_id=?').run('active','target');};
 f.runtime.app.call=async(method,args)=>{
  if(method==='read_thread')return structuredClone(args.threadId==='target'?f.snapshot:snapshot);
  assert.equal(method,'create_thread');creates++;const cwd=path.join(process.env.USERPROFILE,'Documents/Codex',args.target.directoryName),prompt=args.prompt.replace(/&/gu,'&amp;').replace(/</gu,'&lt;').replace(/>/gu,'&gt;');
  snapshot={thread:{id,cwd,title:args.title,model:args.model,reasoningEffort:args.thinking,status:{type:'active'}},turns:[{id:'held-turn',status:'inProgress',items:[{type:'functionCallOutput',name:'create_thread',namespace:'codex_app'}]}]};
  rows=[{type:'session_meta',payload:{id,cwd}},{type:'response_item',payload:{type:'function_call_output',name:'create_thread',namespace:'codex_app',output:'<codex_delegation>\n  <source_thread_id>caller</source_thread_id>\n  <input>'+prompt+'</input>\n</codex_delegation>'}},{type:'turn_context',payload:{turn_id:'held-turn',model:args.model,effort:args.thinking}},{type:'event_msg',payload:{type:'task_started',turn_id:'held-turn'}}];fs.writeFileSync(file,rows.map(row=>JSON.stringify(row)).join('\n')+'\n');state.prepare('INSERT INTO threads VALUES (?,?,?,?,?,?,?)').run(id,cwd,file,0,null,'','');throw new Error('creation_response_lost');
 };
 assert.equal((await f.runtime.engine.scanOne('target')).status,'goal_test_pending');assert.equal(pendingTestRecords(root).length,1);assert.equal(resumes,0);
 await assert.rejects(f.acquireModelTestLease({sourceThreadId:'other-source'}),/model_test_pending/u);assert.equal(findRecord(id,{},root).creation.reconciledFrom,'native-delegation');
 const reply='最终答案：21';snapshot.thread.status.type='idle';snapshot.turns[0].status='completed';snapshot.turns[0].items.push({type:'agentMessage',phase:'final',text:reply});rows.push({type:'response_item',payload:{type:'message',role:'assistant',phase:'final',content:[{type:'output_text',text:reply}]}},{type:'event_msg',payload:{type:'task_complete',turn_id:'held-turn'}});fs.writeFileSync(file,rows.map(row=>JSON.stringify(row)).join('\n')+'\n');
 const restarted=createRuntime('new-scanner',f.settings);restarted.app.call=f.runtime.app.call;Object.assign(restarted.deps,{config:()=>f.settings,acquireSessionLease:async()=>({release:async()=>true}),report:()=>{},resume:f.runtime.deps.resume});const result=await restarted.engine.scanOne('target');assert.equal(result.status,'recovered');assert.equal(creates,1);assert.equal(resumes,1);assert.equal(f.runtime.goal('target').goal_id,'original-goal');assert.equal(findRecord(id,{},root).result.sealed,true);assert.equal(pendingTestRecords(root).length,0);
});

test('the standalone runtime defers Goal inspection when the native owner is unavailable',async t=>{
 const f=fixture(t),previous=process.env.GTAM_STANDALONE_CHILD;
 process.env.GTAM_STANDALONE_CHILD='1';
 const runtime=createRuntime('native-goal-condition-check',f.settings);
 if(previous===undefined)delete process.env.GTAM_STANDALONE_CHILD;else process.env.GTAM_STANDALONE_CHILD=previous;
 const {normaliseConfig}=require('../lib/config.cjs');
 Object.assign(f.settings,normaliseConfig({configSchemaVersion:2,enabled:true,goalInspection:{enabled:true}}));
 runtime.engine.config=f.settings;runtime.deps.config=()=>f.settings;runtime.deps.acquireSessionLease=async()=>({release:async()=>true});runtime.deps.report=()=>{};
 db.prepare('UPDATE thread_goals SET status=? WHERE thread_id=?').run('active','target');f.snapshot.thread.status.type='active';
 runtime.app.call=async method=>method==='list_threads'?{threads:[{id:'target',status:{type:'active'}}],nextCursor:null}:structuredClone(f.snapshot);
 let tests=0;runtime.deps.goalTest=async()=>{tests++;throw new Error('an unavailable native owner must not start a model test');};
  assert.equal(typeof runtime.deps.pauseGoal,'function');assert.equal(typeof runtime.deps.resumeGoal,'function');assert.equal(await runtime.deps.goalControlAvailable(f.snapshot,f.settings,{action:'pause',expectedGoal:runtime.goal('target')}),false);
 const result=(await runtime.inspect())[0];
 assert.equal(result.status,'deferred');assert.equal(result.reason,'native_goal_control_unavailable');assert.equal(tests,0);
 assert.equal(runtime.goal('target').goal_id,'original-goal');assert.equal(runtime.goal('target').status,'active');
});

for(const [channel,threadStatus] of [
 ['native','idle'],['desktop','idle'],['desktop','notLoaded'],['changed','idle'],
 ['native','systemError'],['desktop','systemError'],['changed','systemError'],['new-turn','systemError']
]){
 test('service 503 resumes before IQ and verifies the Goal at dispatch: '+channel+' '+threadStatus,async t=>{
  const f=fixture(t),{normaliseConfig}=require('../lib/config.cjs');
  Object.assign(f.settings,normaliseConfig({configSchemaVersion:2,enabled:true,postModelRequestHookEnabled:true,exceptionPolicies:{service:{enabled:true}}}));
  const {engine,deps}=f.runtime;
  engine.config=f.settings;
  f.snapshot.thread.hostId='local';f.snapshot.thread.cwd=root;
  f.snapshot.thread.status.type=threadStatus;
  const error={message:'unexpected status 503 Service Unavailable: Service temporarily unavailable, url: https://example.invalid/v1/responses, request id: fixture-503'};
  f.snapshot.turns[0].error=error;
  let now=Date.now();deps.now=()=>now;deps.report=()=>{};
  deps.validateGoalTestResult=result=>result.passed===true&&result.threadId==='answer';
  deps.goalTest=async(snapshot,settings,options)=>{
   f.calls.push('test');await options.onCreated({threadId:'answer'});
   return {passed:true,threadId:'answer',lifecycle:'completed'};
  };
  async function send(action,options){
   assert.equal(action,'resume');
   if(channel==='changed')f.snapshot.turns[0].items.push({type:'userMessage',text:'another request'});
   await options.onCommandAttempt();
   f.calls.push(channel);
   db.prepare('UPDATE thread_goals SET status=? WHERE thread_id=?').run('active','target');
   return {confirmed:true,goalId:'original-goal',commandAttempted:true};
  }
  control.command=async(deps,home,snapshot,settings,action,options)=>{
   if(channel==='new-turn')f.snapshot.turns.unshift({id:'user-turn',status:'completed',completedAt:Date.now(),items:[]});
   if(channel==='desktop'||channel==='new-turn')throw Object.assign(new Error('control_owner_unavailable'),{delivery:'not_sent'});
   return send(action,options);
  };
  desktop.command=async(app,snapshot,settings,action,options)=>send(action,options);
  const hook={session_id:'target',turn_id:'failed-turn',status:'failed',hook_event_name:'PostModelRequest',error};
  const fromScan=channel==='desktop'&&threadStatus==='systemError';
  const first=fromScan?await engine.scanOne('target'):await engine.postModelRequest(hook);
  assert.equal(first.status,'waiting_retry');
  assert.equal(Date.parse(first.nextAttemptAt),now+1000);
  now+=999;
  assert.equal((await engine.postModelRequest(hook)).nextAttemptAt,first.nextAttemptAt);
  assert.deepEqual(f.calls,[]);
  now+=1;
  const result=await engine.scanOne('target');
  if(channel==='changed'||channel==='new-turn'){
   assert.deepEqual(f.calls,[]);assert.equal(f.runtime.goal('target').status,'blocked');
  }else{
   assert.equal(result.status,'connectivity_pending',JSON.stringify(result));
   assert.deepEqual(f.calls,[channel]);
   assert.equal(f.runtime.goal('target').status,'active');
   f.snapshot.turns.unshift({id:'connected-turn',status:'inProgress',items:[{id:'reply',type:'agentMessage',text:'Continuing the original task'}]});
   f.snapshot.thread.status.type='active';
   assert.equal((await engine.scanOne('target')).status,'recovered');
   await engine.postModelRequest(hook);
   await engine.scanOne('target');
   assert.deepEqual(f.calls,[channel,'test']);
  }
 });
}

test('the runtime creates a fresh IQ attempt after an unknown creation and resumes the original Goal after compact',async t=>{
 const f=fixture(t),{findRecord,pendingTestRecords}=require('../lib/test-records.cjs');
 for(const name of ['model-tests.jsonl','临时模型测试记录.md'])fs.rmSync(path.join(root,name),{force:true});
 const state=new DatabaseSync(path.join(root,'state_5.sqlite'));t.after(()=>state.close());

 const id='fresh-after-unknown',file=path.join(root,'fresh-after-unknown.jsonl');
 let snapshot,creates=0,compacts=0,resumes=0;
 f.snapshot.turns[0].error={message:defaults.triggerPatterns[0]};
 Object.assign(f.runtime.deps,{
  report:()=>{},observeCompact:undefined,wait:async()=>{},acquireModelTestLease:f.acquireModelTestLease,
  compact:async()=>{compacts++;f.snapshot.turns.unshift({id:'fresh-compact',status:'completed',completedAt:Date.now(),items:[{type:'contextCompaction'}]});},
  resume:async()=>{resumes++;db.prepare('UPDATE thread_goals SET status=? WHERE thread_id=?').run('active','target');}
 });
 f.runtime.app.call=async(method,args)=>{
  if(method==='read_thread')return structuredClone(args.threadId==='target'?f.snapshot:snapshot);
  assert.equal(method,'create_thread');creates++;
  if(creates===1)throw new Error('creation_response_lost');
  const cwd=path.join(process.env.USERPROFILE,'Documents/Codex',args.target.directoryName),reply='最终答案：21';
  snapshot={thread:{id,cwd,title:args.title,model:args.model,reasoningEffort:args.thinking,status:{type:'idle'}},turns:[{id:'new-answer-turn',status:'completed',items:[{type:'functionCallOutput',name:'create_thread',namespace:'codex_app'},{type:'agentMessage',phase:'final',text:reply}]}]};
  const prompt=args.prompt.replace(/&/gu,'&amp;').replace(/</gu,'&lt;').replace(/>/gu,'&gt;');
  const rows=[
   {type:'session_meta',payload:{id,cwd}},
   {type:'response_item',payload:{type:'function_call_output',name:'create_thread',namespace:'codex_app',output:'<codex_delegation>\n  <source_thread_id>caller</source_thread_id>\n  <input>'+prompt+'</input>\n</codex_delegation>'}},
   {type:'turn_context',payload:{turn_id:'new-answer-turn',model:args.model,effort:args.thinking}},
   {type:'event_msg',payload:{type:'task_started',turn_id:'new-answer-turn'}},
   {type:'response_item',payload:{type:'message',role:'assistant',phase:'final',content:[{type:'output_text',text:reply}]}},
   {type:'event_msg',payload:{type:'task_complete',turn_id:'new-answer-turn'}}
  ];
  fs.writeFileSync(file,rows.map(row=>JSON.stringify(row)).join('\n')+'\n');
  state.prepare('INSERT INTO threads VALUES (?,?,?,?,?,?,?)').run(id,cwd,file,0,null,'','');
  return {threadId:id,hostId:'local',projectlessOutputDirectory:path.join(cwd,'outputs')};
 };
 assert.equal((await f.runtime.engine.scanOne('target')).status,'goal_test_pending');
 assert.equal(f.runtime.goal('target').status,'blocked');assert.equal(resumes,0);
 assert.equal((await f.runtime.engine.recover('target')).reason,'model_test_creation_unknown');assert.equal(creates,1);
 const restarted=createRuntime('caller',f.settings);restarted.app.call=f.runtime.app.call;
 Object.assign(restarted.deps,{config:()=>f.settings,acquireSessionLease:async()=>({release:async()=>true}),report:()=>{},resume:f.runtime.deps.resume});
 assert.equal((await restarted.engine.scanOne('target')).status,'recovered');
 assert.equal(creates,2);assert.equal(compacts,1);assert.equal(resumes,1);
 const after=restarted.goal('target');assert.equal(after.goal_id,'original-goal');assert.equal(after.tokens_used,10);assert.equal(after.time_used_seconds,2);
 assert.equal(findRecord(id,{},root).result.sealed,true);
 const intents=fs.readFileSync(path.join(root,'model-tests.jsonl'),'utf8').trim().split(/\r?\n/u).map(line=>JSON.parse(line)).filter(row=>row.type==='creation_intent');
 assert.equal(intents.length,2);assert.notEqual(intents[0].requestKey,intents[1].requestKey);
 assert.equal(pendingTestRecords(root).length,1);assert.equal(pendingTestRecords(root)[0].intent.creationId,intents[0].creationId);
 const lease=await restarted.deps.acquireModelTestLease({sourceThreadId:'other-goal',requestKey:'later-test'});assert.ok(lease);await lease.release();
});

for(const reason of ['thread_archived','thread_missing'])test(reason+' blocks scans, restarts and queued recovery before reading the thread',async t=>{
 const f=fixture(t),{writeJson,hash}=require('../lib/recovery.cjs'),{createTask,writeTask,taskFile,readTask}=require('../lib/task-state.cjs');
 const id='target',key=id+'\nfailed-turn',pending=path.join(root,'pending',hash(id)+'.json'),task=taskFile(root,key);
 writeTask(task,createTask({jobKind:'exception_recovery',jobKey:key,sourceThreadId:id,interruptionId:'failed-turn',phase:'waiting_retry',nextAttemptAt:new Date().toISOString()}));
 writeJson(pending,{id,turnId:'failed-turn',stop:true});
 writeJson(path.join(root,'inspection',id+'.json'),{sourceThreadId:id,status:'paused_owned',pauseReceipt:{confirmed:true,goalId:'original-goal'}});
 const index=new DatabaseSync(indexFile);try{index.exec(reason==='thread_archived'?"UPDATE threads SET archived=1 WHERE id='target'":"DELETE FROM threads WHERE id='target'");}finally{index.close();}
 let reads=0;
 f.runtime.app.call=async method=>{if(method==='list_threads')return {threads:[{id,status:{type:'idle'}}]};reads++;throw new Error('excluded thread read');};
 f.runtime.deps.report=()=>{};
 assert.deepEqual(await f.runtime.scan({registerOnly:true}),[]);
 assert.equal(readTask(task).phase,'superseded');
 assert.equal(fs.existsSync(pending),false);
 const before=fs.readFileSync(task);
 const restarted=createRuntime('caller',f.settings);restarted.deps.config=()=>f.settings;restarted.app.call=f.runtime.app.call;
 assert.deepEqual(await restarted.engine.recover(id,{retryGoalTest:true}),{status:'changed',reason});
 assert.deepEqual(await restarted.scan({retryTasks:[{sourceThreadId:id}]}),[{id,status:'changed',reason}]);
 assert.deepEqual(fs.readFileSync(task),before);
 assert.equal(reads,0);
});
test('Goal mode is required by default and an explicit opt-out allows ordinary Stop recovery',async t=>{
 const f=fixture(t),{normaliseConfig}=require('../lib/config.cjs');
 Object.assign(f.settings,normaliseConfig({enabled:true,stopHookEnabled:true,triggerPatterns:['context limit']}));
 db.exec('DELETE FROM thread_goals');
 f.snapshot.turns[0].error={message:'context limit'};
 f.runtime.deps.report=()=>{};
 let reads=0,compacts=0;f.runtime.app.call=async()=>{reads++;return structuredClone(f.snapshot);};
 f.runtime.deps.compact=async()=>{compacts++;f.snapshot.turns.unshift({id:'compact',status:'completed',completedAt:Date.now(),items:[{type:'contextCompaction'}]});};
 f.runtime.deps.observeCompact=undefined;f.runtime.deps.wait=async()=>{};
 assert.equal((await f.runtime.engine.recover('target',{stop:true,turnId:'failed-turn'})).reason,'goal_required');
 assert.equal(reads,0);assert.equal(compacts,0);
 f.settings.goalModeOnly=false;
 assert.equal((await f.runtime.engine.recover('target',{stop:true,turnId:'failed-turn'})).status,'recovered');
 assert.equal(compacts,1);
});
test('a chat archived after discovery cannot execute a queued command',async t=>{
 const f=fixture(t);
 f.snapshot.turns[0].error={message:defaults.triggerPatterns[0]};
 f.runtime.app.call=async method=>method==='list_threads'?{threads:[f.snapshot.thread]}:structuredClone(f.snapshot);
 const jobs=await f.runtime.scan({registerOnly:true});assert.equal(jobs[0].status,'queued');
 const index=new DatabaseSync(indexFile);try{index.exec("UPDATE threads SET archived=1 WHERE id='target'");}finally{index.close();}
 f.runtime.deps.compact=async()=>assert.fail('archived command');
 assert.equal((await f.runtime.engine.recover('target',jobs[0].options)).reason,'thread_archived');
});
test('archiving before native fallback prevents any desktop navigation',async t=>{
 const f=fixture(t);
 control.command=async()=>{const index=new DatabaseSync(indexFile);try{index.exec("UPDATE threads SET archived=1 WHERE id='target'");}finally{index.close();}throw Object.assign(new Error('control_owner_unavailable'),{delivery:'not_sent'});};
 let desktopCalls=0;desktop.command=async()=>{desktopCalls++;};
 await assert.rejects(f.runtime.deps.compact(f.snapshot,f.settings,{}),e=>e.scopeResult?.reason==='thread_archived');
 assert.equal(desktopCalls,0);
});
