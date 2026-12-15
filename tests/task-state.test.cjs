const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {spawn}=require('node:child_process'),{once}=require('node:events');
const {PHASES,taskFile,createTask,mergeTask,readTask,writeTask,listTasks,leaseFile,acquireLease,readLease}=require('../lib/task-state.cjs');
function rootFixture(t){const root=fs.mkdtempSync(path.join(os.tmpdir(),'gtam-task-state-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));return root;}
test('creates a durable task record without ordinary chat or question plaintext',()=>{
 const task=createTask({jobKind:'exception_recovery',jobKey:'chat-1:turn-1',sourceThreadId:'chat-1',sourceProject:'D:/project',goalEvidence:{goalId:'g1',objectiveHash:'h'},interruptionId:'turn-1',policyFingerprint:'p',testFingerprint:'t'});
 for(const key of ['stateSchemaVersion','writerVersion','jobKind','jobKey','sourceThreadId','sourceProject','goalEvidence','interruptionId','policyFingerprint','testFingerprint','phase','attemptIndex','roundIndex','nextAttemptAt','wakeOn','lastReason','commandReceipt','pauseReceipt','createdAt','updatedAt'])assert.ok(Object.hasOwn(task,key),key);
 assert.equal(task.phase,'queued');assert.equal(task.attemptIndex,0);assert.equal(task.roundIndex,0);assert.equal(task.question,undefined);assert.equal(JSON.stringify(task).includes('objective text'),false);
 assert.ok(PHASES.has(task.phase));
});
test('atomic task writes fsync and round trips the exact record',t=>{
 const root=rootFixture(t),file=taskFile(root,'chat-1:turn-1'),task=createTask({jobKind:'exception_recovery',jobKey:'chat-1:turn-1',sourceThreadId:'chat-1'});
 writeTask(file,task);assert.deepEqual(readTask(file),task);assert.equal(fs.readdirSync(path.dirname(file)).some(name=>name.endsWith('.tmp')),false);
});
test('concurrent readers cannot lose the recovery receipt during a brief sharing conflict',t=>{
 const root=rootFixture(t),file=taskFile(root,'chat:turn');
 const task=createTask({jobKind:'exception_recovery',jobKey:'chat:turn',sourceThreadId:'chat'});
 writeTask(file,task);
 const rename=fs.renameSync,conflicts=['EPERM','EBUSY'];
 t.mock.method(fs,'renameSync',(temp,target)=>{
  if(target===file&&conflicts.length)throw Object.assign(new Error('sharing conflict'),{code:conflicts.shift()});
  rename(temp,target);
 });
 const saved=writeTask(file,{...task,phase:'command_pending',commandReceipt:{commandAttempted:true}});
 assert.deepEqual(readTask(file),saved);
 assert.equal(saved.commandReceipt.commandAttempted,true);
 assert.deepEqual(fs.readdirSync(path.dirname(file)),[path.basename(file)]);
});
test('duplicate events merge without resetting phase, counters, receipts or deadlines',()=>{
 const existing=createTask({jobKind:'exception_recovery',jobKey:'k',sourceThreadId:'chat',phase:'waiting_retry',attemptIndex:3,roundIndex:2,nextAttemptAt:'2026-12-07T10:00:00.000Z',wakeOn:'network_retry',lastReason:'network',commandReceipt:{attempted:false}});
 const incoming=createTask({jobKind:'exception_recovery',jobKey:'k',sourceThreadId:'chat',phase:'queued',attemptIndex:0,roundIndex:0,nextAttemptAt:null,wakeOn:'source_event',lastReason:null,commandReceipt:{attempted:false}});
 const merged=mergeTask(existing,incoming);assert.equal(merged.phase,'waiting_retry');assert.equal(merged.attemptIndex,3);assert.equal(merged.roundIndex,2);assert.equal(merged.nextAttemptAt,existing.nextAttemptAt);assert.equal(merged.wakeOn,'network_retry');assert.equal(merged.lastReason,'network');assert.deepEqual(merged.commandReceipt,existing.commandReceipt);assert.ok(new Date(merged.updatedAt)>=new Date(existing.updatedAt));
});
test('legacy compact and resume uncertainty maps to reconcile_pending',()=>{
 for(const phase of ['compact_unconfirmed','resume_unconfirmed'])assert.equal(createTask({jobKind:'exception_recovery',jobKey:phase,sourceThreadId:'chat',phase}).phase,'reconcile_pending');
});
test('missing, malformed and incomplete records are explicit unknowns',t=>{
 const root=rootFixture(t),missing=readTask(taskFile(root,'missing'));assert.deepEqual(missing,{kind:'missing'});
 const malformed=taskFile(root,'bad');fs.mkdirSync(path.dirname(malformed),{recursive:true});fs.writeFileSync(malformed,'{broken');assert.equal(readTask(malformed).kind,'unknown');assert.equal(readTask(malformed).reason,'task_state_invalid');
 const incomplete=taskFile(root,'incomplete');fs.writeFileSync(incomplete,JSON.stringify({phase:'queued'}));assert.equal(readTask(incomplete).kind,'unknown');assert.equal(readTask(incomplete).reason,'task_state_incomplete');
});
test('listing tasks keeps unknown records instead of skipping them',t=>{
 const root=rootFixture(t),good=createTask({jobKind:'exception_recovery',jobKey:'good',sourceThreadId:'chat'});writeTask(taskFile(root,'good'),good);fs.writeFileSync(taskFile(root,'bad'),'not-json');const list=listTasks(root);assert.equal(list.length,2);assert.ok(list.some(item=>item.kind==='unknown'));assert.ok(list.some(item=>item.jobKey==='good'));
});
test('discovery publishes a complete task once without overwriting execution or unknown records',t=>{
 const {registerTask}=require('../lib/task-state.cjs'),root=rootFixture(t),file=taskFile(root,'discovered'),queued=createTask({jobKind:'exception_recovery',jobKey:'discovered',sourceThreadId:'chat',wakeOn:'scan'});
 assert.deepEqual(registerTask(file,queued),queued);
 const running=writeTask(file,{...queued,phase:'testing',attemptIndex:2,commandReceipt:{commandAttempted:true}}),bytes=fs.readFileSync(file);
 assert.deepEqual(registerTask(file,queued),running);assert.deepEqual(fs.readFileSync(file),bytes);
 fs.writeFileSync(file,'{partial');assert.equal(registerTask(file,queued).kind,'unknown');assert.equal(fs.readFileSync(file,'utf8'),'{partial');
 assert.equal(fs.readdirSync(path.dirname(file)).some(name=>name.endsWith('.tmp')),false);
});
test('a task created by execution during discovery publication wins without byte changes',t=>{
 const {registerTask}=require('../lib/task-state.cjs'),root=rootFixture(t),file=taskFile(root,'race'),queued=createTask({jobKind:'exception_recovery',jobKey:'race',sourceThreadId:'chat'}),running={...queued,phase:'testing',attemptIndex:1},link=fs.linkSync;let bytes;
 t.mock.method(fs,'linkSync',(from,to)=>{writeTask(file,running);bytes=fs.readFileSync(file);return link(from,to);});assert.deepEqual(registerTask(file,queued),running);assert.deepEqual(fs.readFileSync(file),bytes);assert.equal(fs.readdirSync(path.dirname(file)).length,1);
});
test('future task schemas remain unknown rather than becoming writable legacy tasks',t=>{
 const root=rootFixture(t),file=taskFile(root,'future'),value={...createTask({jobKind:'exception_recovery',jobKey:'future',sourceThreadId:'chat'}),stateSchemaVersion:2};
 fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,JSON.stringify(value));const before=fs.readFileSync(file),read=readTask(file);assert.equal(read.kind,'unknown');assert.equal(read.reason,'task_state_unsupported_version');assert.deepEqual(fs.readFileSync(file),before);
});
test('a live lease owner blocks a second worker and release checks nonce and identity',async t=>{
 const root=rootFixture(t),file=leaseFile(root,'chat-1'),ownerA={pid:100,createdAt:'a',parentPid:1,executable:'worker-a'},ownerB={pid:200,createdAt:'b',parentPid:1,executable:'worker-b'};
 const first=await acquireLease(file,{owner:ownerA,probe:async()=>({status:'live',owner:ownerA})});assert.ok(first);assert.deepEqual(readLease(file).owner,ownerA);
 const blocked=await acquireLease(file,{owner:ownerB,probe:async()=>({status:'live',owner:ownerA})});assert.equal(blocked,null);
 assert.equal(await first.release({pid:100,createdAt:'changed',parentPid:1,executable:'worker-a'}),false);assert.ok(readLease(file));assert.equal(await first.release(),true);assert.deepEqual(readLease(file),{kind:'missing'});
});
test('a stale lease is taken over only after explicit dead-owner proof and atomic rename',async t=>{
 const root=rootFixture(t),file=leaseFile(root,'chat-1'),old={pid:100,createdAt:'old',parentPid:1,executable:'worker-old'},fresh={pid:200,createdAt:'new',parentPid:1,executable:'worker-new'};
 const first=await acquireLease(file,{owner:old,probe:async()=>({status:'dead',owner:old})});assert.ok(first);const second=await acquireLease(file,{owner:fresh,probe:async()=>({status:'dead',owner:old})});assert.ok(second);assert.deepEqual(readLease(file).owner,fresh);assert.equal(await first.release(old),false);await second.release(fresh);
});
test('the default owner probe takes over a process that has definitely exited',async t=>{
 const root=rootFixture(t),file=leaseFile(root,'dead-owner'),child=spawn(process.execPath,['-e',''],{windowsHide:true,stdio:'ignore'});await once(child,'exit');
 const old={pid:child.pid,createdAt:'exited',parentPid:1,executable:process.execPath},fresh={pid:process.pid,createdAt:'current',parentPid:1,executable:process.execPath};
 const prior=await acquireLease(file,{owner:old});assert.ok(prior);const current=await acquireLease(file,{owner:fresh});assert.ok(current);assert.equal(readLease(file).owner.pid,process.pid);assert.equal(await prior.release(old),false);await current.release(fresh);
});
test('PID reuse, malformed owner and unknown identity never authorize takeover',async t=>{
 const root=rootFixture(t),file=leaseFile(root,'chat-1'),old={pid:100,createdAt:'old',parentPid:1,executable:'worker-old'},fresh={pid:200,createdAt:'new',parentPid:1,executable:'worker-new'};
 const first=await acquireLease(file,{owner:old,probe:async()=>({status:'live',owner:{...old,createdAt:'reused'}})});assert.ok(first);assert.equal(await acquireLease(file,{owner:fresh,probe:async()=>({status:'unknown'})}),null);await first.release(old);
 fs.writeFileSync(file,'broken');assert.equal(await acquireLease(file,{owner:fresh,probe:async()=>({status:'dead'})}),null);
});
test('two stale contenders cannot both own the same lease',async t=>{
 const root=rootFixture(t),file=leaseFile(root,'chat-1'),old={pid:100,createdAt:'old',parentPid:1,executable:'worker-old'},a={pid:201,createdAt:'a',parentPid:1,executable:'a'},b={pid:202,createdAt:'b',parentPid:1,executable:'b'};
 const original=await acquireLease(file,{owner:old,probe:async()=>({status:'dead',owner:old})});assert.ok(original);const [left,right]=await Promise.all([acquireLease(file,{owner:a,probe:async()=>({status:'dead',owner:old})}),acquireLease(file,{owner:b,probe:async()=>({status:'dead',owner:old})})]);assert.equal(Boolean(left)+Boolean(right),1);const winner=left||right;assert.ok(winner);await winner.release(readLease(file).owner);
});
test('a delayed stale contender cannot expose a live lease as missing to a third worker',async t=>{
 const root=rootFixture(t),file=leaseFile(root,'delayed-stale'),owner=pid=>({pid,createdAt:String(pid),parentPid:1,executable:'fixture-worker'});
 await acquireLease(file,{owner:owner(100)});let finishProbe,third;
 const delayed=acquireLease(file,{owner:owner(202),probe:()=>new Promise(resolve=>finishProbe=resolve)});
 const winner=await acquireLease(file,{owner:owner(201),probe:async()=>({status:'dead'})});assert.ok(winner);
 const rename=fs.renameSync;t.mock.method(fs,'renameSync',(from,to)=>{const result=rename(from,to);if(from===file&&readLease(to).nonce===winner.nonce)third=acquireLease(file,{owner:owner(203)});return result;});
 finishProbe({status:'dead'});assert.equal(await delayed,null);const entrant=await third;
 try{assert.equal(Boolean(winner)+Boolean(entrant),1);assert.equal(readLease(file).nonce,winner.nonce);}finally{await winner.release();await entrant?.release();}
});
