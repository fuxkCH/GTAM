const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const {DatabaseSync}=require('node:sqlite');
const {threadEligibility}=require('../lib/thread-eligibility.cjs');
const {Recovery,hash,writeJson}=require('../lib/recovery.cjs');
const {createTask,taskFile,writeTask,readTask}=require('../lib/task-state.cjs');
const {defaults}=require('./fixtures/recovery-config.cjs');

function fixture(t){
 const root=fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()),'gtam-thread-eligibility-'));
 t.after(()=>{state?.close();history?.close();goals?.close();assert.equal(path.dirname(fs.realpathSync(root)),fs.realpathSync(os.tmpdir()));assert.equal(fs.lstatSync(root).isSymbolicLink(),false);fs.rmSync(root,{recursive:true,force:true});});
 const state=new DatabaseSync(path.join(root,'state_5.sqlite'));
 state.exec('CREATE TABLE threads(id TEXT PRIMARY KEY,archived INTEGER)');
 state.prepare('INSERT INTO threads VALUES (?,?)').run('old',0);
 const history=new DatabaseSync(path.join(root,'thread_history_1.sqlite'));
 history.exec('CREATE TABLE thread_turns(thread_id TEXT,turn_id TEXT,status TEXT,completed_at INTEGER,PRIMARY KEY(thread_id,turn_id))');
 const put=history.prepare('INSERT INTO thread_turns VALUES (?,?,?,?)');
 const now=Date.now();put.run('old','recent','failed',Math.floor((now-86400000)/1000));put.run('old','expired','failed',Math.floor((now-31*86400000)/1000));
 const goals=new DatabaseSync(path.join(root,'goals_1.sqlite'));
 goals.exec('CREATE TABLE thread_goals(thread_id TEXT,status TEXT)');
 return {root,state,history,goals,now};
}
test('failure age uses the stopped turn completion time',t=>{
 const f=fixture(t),settings={maxFailureAgeDays:30};
 f.state.prepare('INSERT INTO threads VALUES (?,?)').run('archived',1);f.state.prepare('INSERT INTO threads VALUES (?,?)').run('removed',0);f.state.prepare('DELETE FROM threads WHERE id=?').run('removed');
 f.history.prepare('INSERT INTO thread_turns VALUES (?,?,?,?)').run('old','archived-turn','failed',Math.floor((f.now-60*86400000)/1000));
 assert.deepEqual(threadEligibility(f.root,'old',{turnId:'recent',settings,now:f.now}),{eligible:true});
 assert.deepEqual(threadEligibility(f.root,'old',{turnId:'expired',settings,now:f.now}),{eligible:false,reason:'failure_too_old'});
 assert.deepEqual(threadEligibility(f.root,'archived',{turnId:'archived-turn',settings,now:f.now}),{eligible:false,reason:'thread_archived'});
 assert.deepEqual(threadEligibility(f.root,'removed',{turnId:'recent',settings,now:f.now}),{eligible:false,reason:'thread_missing'});
});
test('Goal-only mode requires a current active, blocked or paused Goal',t=>{
 const f=fixture(t),settings={goalModeOnly:true};
 assert.deepEqual(threadEligibility(f.root,'old',{settings,now:f.now}),{eligible:false,reason:'goal_required'});
 const add=f.goals.prepare('INSERT INTO thread_goals VALUES (?,?)');
 for(const status of ['active','blocked','paused']){add.run('old',status);assert.deepEqual(threadEligibility(f.root,'old',{settings,now:f.now}),{eligible:true});f.goals.prepare('DELETE FROM thread_goals WHERE thread_id=?').run('old');}
 add.run('old','complete');assert.deepEqual(threadEligibility(f.root,'old',{settings,now:f.now}),{eligible:false,reason:'goal_required'});
});
test('an archived queued recovery becomes terminal before any control action',async t=>{
 const f=fixture(t),id='old',turn='expired',jobKey=id+'\n'+turn,settings={...defaults,enabled:true,maxFailureAgeDays:30},pending=path.join(f.root,'pending',hash(id)+'.json');
 fs.mkdirSync(path.dirname(pending),{recursive:true});writeJson(pending,{id,stop:true,turnId:turn});
 const taskPath=taskFile(f.root,jobKey);writeTask(taskPath,createTask({jobKind:'exception_recovery',jobKey,sourceThreadId:id,phase:'waiting_retry',nextAttemptAt:new Date().toISOString(),wakeOn:'deadline'}));
 const connectionPath=path.join(f.root,'state/connectivity',hash(id)+'.json');writeJson(connectionPath,{id,jobKey,status:'deferred',lastFailureId:turn,nextAttemptAt:new Date().toISOString(),awaitingConnectivity:true});
 f.state.prepare('UPDATE threads SET archived=1 WHERE id=?').run(id);
 let actions=0;const recovery=new Recovery(settings,f.root,{threadEligibility:(threadId,options)=>threadEligibility(f.root,threadId,{...options,now:f.now}),read:async threadId=>{actions++;return {thread:{id:threadId},turns:[{id:turn,status:'failed',completedAt:f.now-31*86400000,items:[]}]};},goal:async()=>null,compact:async()=>{actions++;},resumeConnectivity:async()=>{actions++;},log:()=>{}});
 assert.deepEqual(await recovery.recover(id,{retryGoalTest:true,registerOnly:true}),{status:'changed',reason:'thread_archived'});
 assert.equal(readTask(taskPath).phase,'superseded');assert.equal(readTask(taskPath).nextAttemptAt,null);
 assert.equal(JSON.parse(fs.readFileSync(connectionPath)).status,'changed');assert.equal(fs.existsSync(pending),false);assert.equal(actions,0);
 assert.deepEqual(await recovery.recover(id,{retryGoalTest:true,registerOnly:true}),{status:'changed',reason:'thread_archived'});
});
test('turn completion is checked at the exact day boundary, including Stop text',t=>{
 const f=fixture(t),settings={maxFailureAgeDays:30},turnId='reply';
 const snapshot={turns:[{id:turnId,status:'completed',completedAt:new Date(f.now-30*86400000).toISOString()}]};
 const check=now=>threadEligibility(f.root,'old',{settings,snapshot,turnId,now});
 assert.equal(check(f.now).eligible,true);
 assert.equal(check(f.now+1).reason,'failure_too_old');
 delete snapshot.turns[0].completedAt;
 assert.equal(check(f.now).reason,'stop_time_unavailable');
});
test('an unreadable index is temporary and cannot imply a deleted chat',t=>{
 const f=fixture(t);
 f.state.exec('BEGIN EXCLUSIVE');
 try{assert.equal(threadEligibility(f.root,'old').reason,'thread_metadata_unavailable');}
 finally{f.state.exec('ROLLBACK');}
 assert.equal(threadEligibility(f.root,'old').eligible,true);
 assert.equal(threadEligibility(path.join(f.root,'no-index'),'old').reason,'thread_metadata_unavailable');
});

test('expiry retires only the old stopped turn and preserves a later failure',async t=>{
 const f=fixture(t),id='old',settings={...defaults,enabled:true,goalModeOnly:false};
 const deps={threadEligibility:(id,options)=>threadEligibility(f.root,id,options)};
 const {checkThreadScope}=require('../lib/thread-eligibility.cjs');
 for(const turn of ['expired','recent'])writeTask(taskFile(f.root,id+'\n'+turn),createTask({jobKind:'exception_recovery',jobKey:id+'\n'+turn,sourceThreadId:id,interruptionId:turn,phase:'waiting_retry'}));
 const pendingFile=path.join(f.root,'pending',hash(id)+'.json');
 writeJson(pendingFile,{id,turnId:'recent'});
 const result=await checkThreadScope(f.root,id,deps,{settings,turnId:'expired',now:f.now});
 assert.equal(result.reason,'failure_too_old');
 assert.equal(readTask(taskFile(f.root,id+'\nexpired')).phase,'superseded');
 assert.equal(readTask(taskFile(f.root,id+'\nrecent')).phase,'waiting_retry');
 assert.equal(fs.existsSync(pendingFile),true);
 assert.equal(await checkThreadScope(f.root,id,deps,{settings,turnId:'recent',now:f.now}),null);
});
test('temporary metadata failures preserve queued work and its retry deadline',async t=>{
 const f=fixture(t),id='old',key=id+'\nrecent',file=taskFile(f.root,key);
 writeTask(file,createTask({jobKind:'exception_recovery',jobKey:key,sourceThreadId:id,interruptionId:'recent',phase:'waiting_retry',nextAttemptAt:new Date(f.now+300000).toISOString()}));
 const before=fs.readFileSync(file),{checkThreadScope}=require('../lib/thread-eligibility.cjs');
 f.state.exec('BEGIN EXCLUSIVE');
 try{assert.deepEqual(await checkThreadScope(f.root,id,{threadEligibility:id=>threadEligibility(f.root,id)}),{status:'evidence_pending',reason:'thread_metadata_unavailable'});}
 finally{f.state.exec('ROLLBACK');}
 assert.deepEqual(fs.readFileSync(file),before);
});

test('a stale queued failure uses the latest stopped turn of the chat',t=>{
 const f=fixture(t),settings={maxFailureAgeDays:30};
 const snapshot={thread:{status:{type:'idle'}},turns:[{id:'recent',completedAt:f.now-86400000},{id:'expired',completedAt:f.now-31*86400000}]};
 assert.equal(threadEligibility(f.root,'old',{turnId:'expired',snapshot,settings,now:f.now}).eligible,true);
 snapshot.thread.status.type='active';
 snapshot.turns[0].completedAt=null;
 assert.equal(threadEligibility(f.root,'old',{turnId:'expired',snapshot,settings,now:f.now}).eligible,true);
});

test('an expired compact wrapper retires the original recovery task too',async t=>{
 const f=fixture(t),id='old',settings={...defaults,enabled:true,goalModeOnly:false};
 const {checkThreadScope}=require('../lib/thread-eligibility.cjs');
 const original='expired',wrapper='old-compact',key=id+'\n'+original,file=taskFile(f.root,key);
 f.history.prepare('INSERT INTO thread_turns VALUES (?,?,?,?)').run(id,wrapper,'completed',Math.floor((f.now-31*86400000)/1000));
 writeTask(file,createTask({jobKind:'exception_recovery',jobKey:key,sourceThreadId:id,interruptionId:original,phase:'waiting_retry'}));
 const pending=path.join(f.root,'pending',hash(id)+'.json');writeJson(pending,{id,turnId:original});
 const result=await checkThreadScope(f.root,id,{threadEligibility:(id,options)=>threadEligibility(f.root,id,options)},{settings,snapshot:{turns:[{id:wrapper,completedAt:f.now-31*86400000}]},now:f.now});
 assert.equal(result.reason,'failure_too_old');
 assert.equal(readTask(file).phase,'superseded');
 assert.equal(fs.existsSync(pending),false);
});
