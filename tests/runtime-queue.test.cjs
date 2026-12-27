const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),os=require('node:os'),{DatabaseSync}=require('node:sqlite');
const parent=fs.realpathSync(os.tmpdir()),root=fs.mkdtempSync(path.join(parent,'gtam-runtime-queue-'));
process.env.CODEX_HOME=root;process.env.COMPACT_TRIGGER_DATA=root;
const {createRuntime:runtimeFactory}=require('../lib/runtime.cjs'),{defaults}=require('./fixtures/recovery-config.cjs'),{listTasks}=require('../lib/task-state.cjs'),{RecoveryQueue}=require('../lib/task-scheduler.cjs');
const state=new DatabaseSync(path.join(root,'state_5.sqlite'));state.exec('CREATE TABLE threads (id TEXT PRIMARY KEY,archived INTEGER)');
function createRuntime(id,settings){const runtime=runtimeFactory(id,settings);runtime.deps.config=()=>settings;return runtime;}
const db=new DatabaseSync(path.join(root,'goals_1.sqlite'));db.exec('CREATE TABLE thread_goals (thread_id TEXT, goal_id TEXT, objective TEXT, status TEXT, token_budget INTEGER, tokens_used INTEGER, time_used_seconds INTEGER)');
test.beforeEach(()=>{state.exec('DELETE FROM threads');db.exec('DELETE FROM thread_goals');for(const directory of ['state','pending','tasks'])fs.rmSync(path.join(root,directory),{recursive:true,force:true});});
test.after(()=>{state.close();db.close();assert.equal(path.dirname(fs.realpathSync(root)),parent);assert.equal(fs.lstatSync(root).isSymbolicLink(),false);fs.rmSync(root,{recursive:true,force:true});});
test('20 candidates and later arrivals are durably registered while the first IQ answer is held',async()=>{
 const snapshots=new Map(),settings={...defaults,enabled:true},runtime=createRuntime('caller',settings),calls=[];
 runtime.deps.validateGoalTestResult=()=>true; // Queue tests replace the model and audit boundary, not their validation internals.
 const add=id=>{state.prepare('INSERT INTO threads VALUES (?,0)').run(id);db.prepare('INSERT INTO thread_goals VALUES (?,?,?,?,?,?,?)').run(id,id+'-goal','Original objective','blocked',null,10,2);snapshots.set(id,{thread:{id,model:'same-model',reasoningEffort:'max',status:{type:'idle'}},turns:[{id:id+'-interruption',status:'failed',completedAt:Date.now(),error:{message:defaults.triggerPatterns[0]},items:[]}]});};
 for(let i=0;i<20;i++)add('chat-'+i);
 runtime.app.call=async(method,params)=>method==='list_threads'?{threads:[...snapshots.values()].map(v=>v.thread)}:structuredClone(snapshots.get(params.threadId));
 runtime.deps.config=()=>settings;runtime.deps.log=()=>{};runtime.deps.report=()=>{};runtime.deps.acquireSessionLease=async()=>({release:async()=>true});runtime.deps.acquireModelTestLease=async()=>({release:async()=>true});
 runtime.deps.compact=async snapshot=>{calls.push('compact:'+snapshot.thread.id);snapshots.get(snapshot.thread.id).turns.unshift({id:snapshot.thread.id+'-compact',status:'completed',completedAt:Date.now(),items:[{type:'contextCompaction'}]});};runtime.deps.observeCompact=undefined;runtime.deps.wait=async()=>{};
 let release,started;const first=new Promise(resolve=>started=resolve);runtime.deps.goalTest=async snapshot=>{calls.push('test:'+snapshot.thread.id);if(snapshot.thread.id==='chat-0'){started();await new Promise(resolve=>release=resolve);}return {passed:true,answer:'21'};};runtime.deps.resume=async snapshot=>db.prepare('UPDATE thread_goals SET status=? WHERE thread_id=?').run('active',snapshot.thread.id);
 const start=performance.now(),scan=runtime.scan({registerOnly:true});let jobs,timer;
 try{jobs=await Promise.race([scan,new Promise((_,reject)=>timer=setTimeout(()=>reject(new Error('discovery_waited_for_IQ_answer')),1000))]);}catch(error){release?.();await scan;throw error;}finally{clearTimeout(timer);}
 assert.equal(jobs.length,20);assert.equal(listTasks(root).length,20);assert.deepEqual(calls,[]);assert.ok(performance.now()-start<15000);
 const queue=new RecoveryQueue({execute:job=>runtime.engine.recover(job.id,job.options)});queue.enqueue(jobs);await first;
 try{add('new-arrival');const before=performance.now(),next=await runtime.scan({registerOnly:true});queue.enqueue(next);assert.equal(listTasks(root).length,21);assert.equal(queue.size,21);assert.equal(calls.filter(v=>v.startsWith('test:')).length,1);assert.ok(performance.now()-before<15000);}
 finally{release();await queue.idle();}
 assert.equal(calls.filter(v=>v.startsWith('test:')).length,21);assert.equal(listTasks(root).filter(v=>v.phase==='resolved').length,21);
});
test('periodic discovery cannot bypass a persisted future retry deadline',async()=>{
 const {createTask,taskFile,writeTask}=require('../lib/task-state.cjs'),id='future',interruptionId='future-turn',settings={...defaults,enabled:true},runtime=createRuntime('caller',settings),future=new Date(Date.now()+60000).toISOString();
 state.prepare('INSERT INTO threads VALUES (?,0)').run(id);db.prepare('INSERT INTO thread_goals VALUES (?,?,?,?,?,?,?)').run(id,'future-goal','Future objective','blocked',null,1,1);
 runtime.app.call=async(method)=>method==='list_threads'?{threads:[{id,status:{type:'idle'}}]}:{thread:{id,status:{type:'idle'},model:'same-model'},turns:[{id:interruptionId,status:'failed',completedAt:Date.now(),error:{message:defaults.triggerPatterns[0]},items:[]}]};
 const file=taskFile(root,id+'\n'+interruptionId);writeTask(file,createTask({jobKind:'exception_recovery',jobKey:id+'\n'+interruptionId,sourceThreadId:id,interruptionId,phase:'waiting_retry',nextAttemptAt:future,wakeOn:'deadline'}));const before=fs.readFileSync(file);
 const result=(await runtime.scan({registerOnly:true})).find(value=>value.id===id);assert.equal(result.status,'waiting_retry');assert.equal(result.nextAttemptAt,future);assert.deepEqual(fs.readFileSync(file),before);
});

test('periodic discovery requeues a changed network task for the same blocked failure',async()=>{
 const {normaliseConfig}=require('../lib/config.cjs'),{taskFile,readTask}=require('../lib/task-state.cjs');
 const id='changed-network',turnId='failed',settings=normaliseConfig({enabled:true,exceptionPolicies:{service:{enabled:true}}}),runtime=createRuntime('caller',settings),calls=[];
 let now=Date.now();runtime.deps.now=()=>now;
 state.prepare('INSERT INTO threads VALUES (?,0)').run(id);
 db.prepare('INSERT INTO thread_goals VALUES (?,?,?,?,?,?,?)').run(id,'original-goal','Original objective','blocked',null,1,1);
 const snapshot={thread:{id,cwd:root,hostId:'local',model:'fixture',reasoningEffort:'high',status:{type:'systemError'}},turns:[{id:turnId,status:'failed',completedAt:now,error:{httpStatus:503,message:'HTTP 503'},items:[]}]};
 runtime.app.call=async method=>{assert.equal(method,'list_threads');return {threads:[snapshot.thread]};};
 runtime.deps.read=async()=>structuredClone(snapshot);runtime.deps.log=()=>{};runtime.deps.report=()=>{};
 runtime.deps.acquireSessionLease=async()=>({release:async()=>{}});runtime.deps.acquireModelTestLease=async()=>({release:async()=>{}});
 runtime.deps.validateGoalTestResult=()=>true;
 runtime.deps.resumeConnectivity=async(source,config,options)=>{calls.push('resume');await options.onCommandAttempt({channel:'native'});db.prepare('UPDATE thread_goals SET status=? WHERE thread_id=?').run('active',id);snapshot.thread.status.type='active';return {confirmed:true,goalId:'original-goal',channel:'native'};};
 runtime.deps.goalTest=async()=>{calls.push('test');return {passed:true,lifecycle:'completed'};};
 assert.equal((await runtime.scan())[0].status,'waiting_retry');now+=1000;
 db.prepare('UPDATE thread_goals SET status=? WHERE thread_id=?').run('active',id);
 assert.equal((await runtime.scan())[0].status,'changed');
 db.prepare('UPDATE thread_goals SET status=? WHERE thread_id=?').run('blocked',id);
 const file=taskFile(root,id+'\n'+turnId),before=fs.readFileSync(file),jobs=await runtime.scan({registerOnly:true});
 assert.equal(jobs[0].status,'queued');assert.deepEqual(fs.readFileSync(file),before);assert.deepEqual(calls,[]);
 assert.equal((await runtime.scan())[0].status,'waiting_retry');now+=1000;
 assert.equal((await runtime.scan())[0].status,'connectivity_pending');
 snapshot.turns.unshift({id:'resumed',status:'inProgress',items:[{id:'reply',type:'agentMessage',text:'Continuing'}]});
 assert.equal((await runtime.scan())[0].status,'recovered');assert.deepEqual(calls,['resume','test']);assert.equal(readTask(file).phase,'resolved');
});
for(const field of ['model','reasoningEffort'])test('runtime scans continue network recovery across a '+field+' change during IQ',async()=>{
 const {normaliseConfig}=require('../lib/config.cjs'),{taskFile,readTask}=require('../lib/task-state.cjs');
 const id='network-settings-'+field,settings=normaliseConfig({enabled:true,exceptionPolicies:{service:{enabled:true}}}),runtime=createRuntime('caller',settings),calls=[];
 let now=Date.now();runtime.deps.now=()=>now;
 state.prepare('INSERT INTO threads VALUES (?,0)').run(id);
 db.prepare('INSERT INTO thread_goals VALUES (?,?,?,?,?,?,?)').run(id,'goal-'+id,'Original objective','blocked',null,1,1);
 const snapshot={thread:{id,cwd:root,hostId:'local',model:'fixture',reasoningEffort:'high',status:{type:'systemError'}},turns:[{id:'failed',status:'failed',completedAt:now,error:{httpStatus:503},items:[]}]};
 runtime.app.call=async method=>{assert.equal(method,'list_threads');return {threads:[snapshot.thread]};};
 runtime.deps.read=async()=>structuredClone(snapshot);runtime.deps.log=()=>{};runtime.deps.report=()=>{};
 runtime.deps.acquireSessionLease=async()=>({release:async()=>{}});runtime.deps.acquireModelTestLease=async()=>({release:async()=>{}});
 runtime.deps.validateGoalTestResult=()=>true;
 runtime.deps.resumeConnectivity=async(source,config,options)=>{calls.push('resume');await options.onCommandAttempt({channel:'native'});db.prepare('UPDATE thread_goals SET status=? WHERE thread_id=?').run('active',id);snapshot.thread.status.type='active';return {confirmed:true,goalId:'goal-'+id,channel:'native'};};
 runtime.deps.goalTest=async source=>{calls.push('test');if(calls.length===2)snapshot.thread[field]='updated';else assert.equal(source.thread[field],'updated');return {passed:true,lifecycle:'completed'};};
 assert.equal((await runtime.scan())[0].status,'waiting_retry');now+=1000;
 assert.equal((await runtime.scan())[0].status,'connectivity_pending');
 snapshot.turns.unshift({id:'resumed',status:'inProgress',items:[{id:'reply',type:'agentMessage',text:'Continuing'}]});
 assert.equal((await runtime.scan())[0].status,'deferred');
 assert.equal(readTask(taskFile(root,id+'\nfailed')).phase,'waiting_retry');
 assert.equal((await runtime.scan())[0].status,'recovered');assert.deepEqual(calls,['resume','test','test']);
});
test('a standalone scan registers every candidate before executing its first model test',async()=>{
 const settings={...defaults,enabled:true},runtime=createRuntime('caller',settings),snapshots=new Map();
 runtime.deps.validateGoalTestResult=()=>true;
 for(const id of ['first','second']){state.prepare('INSERT INTO threads VALUES (?,0)').run(id);db.prepare('INSERT INTO thread_goals VALUES (?,?,?,?,?,?,?)').run(id,id+'-goal','Objective','blocked',null,1,1);snapshots.set(id,{thread:{id,status:{type:'idle'},model:'fixture'},turns:[{id:id+'-turn',status:'failed',completedAt:Date.now(),error:{message:defaults.triggerPatterns[0]},items:[]}]});}
 runtime.app.call=async(method,args)=>method==='list_threads'?{threads:[...snapshots.values()].map(value=>value.thread)}:structuredClone(snapshots.get(args.threadId));runtime.deps.config=()=>settings;runtime.deps.log=()=>{};runtime.deps.report=()=>{};runtime.deps.acquireSessionLease=async()=>({release:async()=>true});runtime.deps.acquireModelTestLease=async()=>({release:async()=>true});runtime.deps.wait=async()=>{};runtime.deps.observeCompact=undefined;
 runtime.deps.compact=async snapshot=>snapshots.get(snapshot.thread.id).turns.unshift({id:snapshot.thread.id+'-compact',status:'completed',completedAt:Date.now(),items:[{type:'contextCompaction'}]});
 runtime.deps.goalTest=async()=>{assert.equal(listTasks(root).length,2);return {passed:true,answer:'21'};};runtime.deps.resume=async snapshot=>db.prepare('UPDATE thread_goals SET status=? WHERE thread_id=?').run('active',snapshot.thread.id);
 assert.deepEqual((await runtime.scan()).map(result=>result.status),['recovered','recovered']);assert.equal(listTasks(root).filter(value=>value.phase==='resolved').length,2);
});
test('a stale failed-request queue cannot prevent discovery of a new matching failure',async()=>{
 const {hash,writeJson}=require('../lib/recovery.cjs'),id='stale-new-failure',settings={...defaults,enabled:true},runtime=createRuntime('caller',settings);
 state.prepare('INSERT INTO threads VALUES (?,0)').run(id);db.prepare('INSERT INTO thread_goals VALUES (?,?,?,?,?,?,?)').run(id,'same-goal','Objective','blocked',null,1,1);
 writeJson(path.join(root,'pending',hash(id)+'.json'),{id,stop:true,turnId:'old-failure',requestFailed:true});
 runtime.app.call=async(method)=>method==='list_threads'?{threads:[{id,status:{type:'idle'}}]}:{thread:{id,status:{type:'idle'},model:'same-model'},turns:[{id:'new-failure',status:'failed',completedAt:Date.now(),error:{message:defaults.triggerPatterns[0]},items:[]}]};
 const result=await runtime.scan({registerOnly:true});
 assert.equal(result.length,1);assert.equal(result[0].status,'queued');assert.equal(result[0].options.turnId,'new-failure');assert.equal(result[0].options.requestFailed,false);
 assert.equal(listTasks(root)[0].interruptionId,'new-failure');
});
test('a newly discovered failure behind a stale queue still needs a passing IQ result before real recovery',async()=>{
 const {hash,writeJson}=require('../lib/recovery.cjs'),id='stale-recovery',settings={...defaults,enabled:true},runtime=createRuntime('caller',settings),calls=[];
 state.prepare('INSERT INTO threads VALUES (?,0)').run(id);db.prepare('INSERT INTO thread_goals VALUES (?,?,?,?,?,?,?)').run(id,'same-goal','Objective','blocked',null,1,1);
 writeJson(path.join(root,'pending',hash(id)+'.json'),{id,stop:true,turnId:'old-failure',requestFailed:true});
 const snapshot={thread:{id,status:{type:'idle'},model:'same-model'},turns:[{id:'new-failure',status:'failed',completedAt:Date.now(),error:{message:defaults.triggerPatterns[0]},items:[]}]};
 runtime.app.call=async(method)=>method==='list_threads'?{threads:[snapshot.thread]}:structuredClone(snapshot);
 runtime.deps.config=()=>settings;runtime.deps.log=()=>{};runtime.deps.report=()=>{};runtime.deps.validateGoalTestResult=()=>true;runtime.deps.acquireSessionLease=async()=>({release:async()=>true});runtime.deps.acquireModelTestLease=async()=>({release:async()=>true});runtime.deps.observeCompact=undefined;runtime.deps.wait=async()=>{};
 runtime.deps.compact=async()=>{calls.push('compact');snapshot.turns.unshift({id:'new-compact',status:'completed',completedAt:Date.now(),items:[{type:'contextCompaction'}]});};
 let passed=false;runtime.deps.goalTest=async()=>{calls.push('test');return passed?{passed:true,answer:'21'}:{passed:false,reason:'test_answer_incorrect',answer:'29'};};
 runtime.deps.resume=async()=>{calls.push('resume');db.prepare('UPDATE thread_goals SET status=? WHERE thread_id=?').run('active',id);};
 const jobs=await runtime.scan({registerOnly:true});assert.equal((await runtime.engine.recover(id,jobs[0].options)).status,'goal_test_failed');assert.deepEqual(calls,['compact','test']);assert.equal(runtime.goal(id).status,'blocked');
 passed=true;assert.equal((await runtime.scan())[0].status,'recovered');assert.deepEqual(calls,['compact','test','test','resume']);assert.equal(runtime.goal(id).status,'active');assert.equal(runtime.goal(id).goal_id,'same-goal');
});

test('the periodic scan matches a saved failure behind empty history pages and executes the complete recovery',async()=>{
 const {hash,writeJson}=require('../lib/recovery.cjs'),id='recorded-empty-history',interruptionId='original-limit',settings={...defaults,enabled:true},runtime=createRuntime('caller',settings),calls=[];
 state.prepare('INSERT INTO threads VALUES (?,0)').run(id);db.prepare('INSERT INTO thread_goals VALUES (?,?,?,?,?,?,?)').run(id,'original-goal','Original objective','blocked',null,10,2);
 const thread={id,cwd:root,hostId:'local',model:'same-model',reasoningEffort:'max',status:{type:'idle'}},empty=n=>({id:'empty-'+n,status:'interrupted',completedAt:Date.now(),error:null,items:[]}),original={id:interruptionId,status:'failed',completedAt:Date.now(),error:{message:defaults.triggerPatterns[0]},items:[]};let compacted=false;
 writeJson(path.join(root,'state',hash(id+'\n'+interruptionId)+'.json'),{id,interruptionId,status:'deferred',reason:'draft_present',commandAttempted:false,sourceCwd:root,sourceModel:thread.model,sourceEffort:thread.reasoningEffort,goalBefore:{goalId:'original-goal',objectiveHash:hash('Original objective'),tokenBudget:null,tokensUsed:10,timeUsedSeconds:2}});
 writeJson(path.join(root,'pending',hash(id)+'.json'),{id,stop:true,turnId:interruptionId,requestFailed:true});
 runtime.app.call=async(method,args)=>{if(method==='list_threads')return {threads:[thread]};if(args.cursor)return {thread,turns:[original],page:{hasMore:false}};return {thread,turns:[...(compacted?[{id:'fresh-compact',status:'completed',completedAt:Date.now(),items:[{type:'contextCompaction',id:'summary'}]}]:[]),empty(2),empty(1)],page:{hasMore:true,nextCursor:'older'}};};
 runtime.deps.config=()=>settings;runtime.deps.log=()=>{};runtime.deps.report=()=>{};runtime.deps.validateGoalTestResult=()=>true;runtime.deps.acquireSessionLease=async()=>({release:async()=>true});runtime.deps.acquireModelTestLease=async()=>({release:async()=>true});runtime.deps.observeCompact=undefined;runtime.deps.wait=async()=>{};
 runtime.deps.compact=async()=>{calls.push('compact');compacted=true;};runtime.deps.goalTest=async()=>{calls.push('test');return {passed:true,answer:'21'};};runtime.deps.resume=async()=>{calls.push('resume');db.prepare('UPDATE thread_goals SET status=? WHERE thread_id=?').run('active',id);};
 const jobs=await runtime.scan({registerOnly:true});assert.equal(jobs[0].status,'queued');assert.equal(jobs[0].options.turnId,interruptionId);assert.deepEqual(calls,[]);
 assert.equal((await runtime.engine.recover(id,jobs[0].options)).status,'recovered');assert.deepEqual(calls,['compact','test','resume']);assert.equal(runtime.goal(id).goal_id,'original-goal');assert.equal(runtime.goal(id).status,'active');assert.equal(listTasks(root)[0].phase,'resolved');
});
for(const status of ['interrupted','completed'])test('a stale queued failure explains a newer '+status+' turn without resuming it',async()=>{
 const {hash,writeJson}=require('../lib/recovery.cjs'),id='stale-'+status,settings={...defaults,enabled:true},runtime=createRuntime('caller',settings),reports=[];
 state.prepare('INSERT INTO threads VALUES (?,0)').run(id);db.prepare('INSERT INTO thread_goals VALUES (?,?,?,?,?,?,?)').run(id,'same-goal','Objective',status==='completed'?'paused':'blocked',null,1,1);
 writeJson(path.join(root,'pending',hash(id)+'.json'),{id,stop:true,turnId:'old-failure',requestFailed:true});
 const snapshot={thread:{id,title:'Source',cwd:root,hostId:'local',status:{type:'idle'},model:'same-model'},turns:[{id:'new-turn',status,completedAt:Date.now(),error:null,items:status==='completed'?[{type:'agentMessage',text:'Goal paused'}]:[]},{id:'old-failure',status:'failed',completedAt:Date.now(),error:{message:defaults.triggerPatterns[0]},items:[]}]};
 runtime.app.call=async(method)=>method==='list_threads'?{threads:[snapshot.thread]}:structuredClone(snapshot);
 runtime.deps.report=(state,thread)=>reports.push({state,thread});runtime.deps.compact=async()=>assert.fail('must not compact a changed source');runtime.deps.resume=async()=>assert.fail('must not resume a changed source');
 const result=await runtime.scan({registerOnly:true});
 assert.equal(result[0].status,'deferred');assert.equal(result[0].reason,'pending_source_turn_changed');assert.equal(result[0].currentTurnId,'new-turn');assert.equal(result[0].currentTurnStatus,status);
 assert.equal(reports.length,1);assert.equal(reports[0].state.id,id);assert.equal(reports[0].state.interruptionId,'old-failure');assert.equal(reports[0].thread.id,id);assert.equal(listTasks(root).length,0);
 assert.equal((await runtime.scan({registerOnly:true}))[0].reason,'pending_source_turn_changed');assert.equal(reports.length,2);
 snapshot.turns.unshift({id:'later-failure',status:'failed',completedAt:Date.now(),error:{message:defaults.triggerPatterns[0]},items:[]});
 const next=(await runtime.scan({registerOnly:true}))[0];assert.equal(next.status,'queued');assert.equal(next.options.turnId,'later-failure');assert.equal(listTasks(root).length,1);
});
