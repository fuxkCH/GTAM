const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {spawnSync}=require('node:child_process');
const {Recovery,hash,readJson}=require('../lib/recovery.cjs'),desktop=require('../lib/desktop.cjs');
const {defaults}=require('./fixtures/recovery-config.cjs');
function fixture(t){
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'compact-command-lifecycle-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 const failure={id:'failure',status:'failed',error:{message:defaults.triggerPatterns[0]},items:[]};
 const snapshot={thread:{id:'source',title:'Business',status:{type:'idle'},model:'model',reasoningEffort:'max'},turns:[failure]};
 const goal={goal_id:'original',objective:'preserve',status:'blocked',token_budget:null,tokens_used:1},calls=[];
 const file=path.join(root,'state',hash('source\nfailure')+'.json'),saved=()=>readJson(file);
 const f={root,snapshot,goal,calls,saved,pending:()=>readJson(path.join(root,'pending',hash('source')+'.json'))};
 f.native=async action=>{
  calls.push({action,status:saved()?.status,attempted:saved()?.commandAttempted});
  if(action==='inspect'||action==='check-composer')return {title:'Business',hasDraft:false,idleMs:5000,inputTick:10};
  if(action==='activate-compact-menu')snapshot.turns=[{id:'compact',status:'completed',items:[{type:'contextCompaction'}]},failure];
  return {menuOpened:true,inputTick:10,title:'Business',ownedCommand:'/compact'};
 };
 f.deps={read:async()=>structuredClone(snapshot),goal:()=>({...goal}),log:()=>{},wait:async()=>{},goalTest:async()=>({passed:true}),
  compact:(s,c,options)=>desktop.command({call:async()=>{}},s,c,'compact',{...options,nativeImpl:(...args)=>f.native(...args)}),
  resume:async()=>{calls.push({action:'resume'});goal.status='active';}};
 f.engine=new Recovery({...defaults,enabled:true},root,f.deps);return f;
}
test('only the activation boundary commits command_pending; all earlier desktop work remains retryable',async t=>{
 const f=fixture(t);assert.equal((await f.engine.scanOne('source')).status,'recovered');
 const preparation=f.calls.filter(c=>['show','wait-main','wait-target','check-composer','open-compact-menu','compact-menu-state'].includes(c.action));
 assert.equal(preparation.length,6);assert.ok(preparation.every(c=>c.status==='preparing_command'&&c.attempted===false));
 assert.deepEqual(f.calls.find(c=>c.action==='activate-compact-menu'),{action:'activate-compact-menu',status:'command_pending',attempted:true});
});
test('switching chats before activation is deferred even when owned-menu cleanup is unsafe',async t=>{
 const f=fixture(t),native=f.native;
 f.native=async action=>{if(action==='compact-menu-state')throw Object.assign(new Error('selected_chat_changed'),{commandAttempted:false,safeToRetry:false});if(action==='cancel-compact-menu')throw new Error('user_input_detected');return native(action);};
 assert.equal((await f.engine.scanOne('source')).status,'deferred');assert.equal(f.pending().turnId,'failure');assert.equal(f.goal.status,'blocked');assert.ok(!f.calls.some(c=>c.action==='activate-compact-menu'));
 f.native=native;assert.equal((await f.engine.scanOne('source')).status,'recovered');assert.equal(f.calls.filter(c=>c.action==='activate-compact-menu').length,1);
});
test('a preparation timeout cannot become a permanently unknown Compact command',async t=>{
 const f=fixture(t);f.native=async()=>{throw new Error('desktop_process_timeout');};
 assert.equal((await f.engine.scanOne('source')).status,'deferred');assert.equal(f.pending().id,'source');assert.equal(f.saved().commandAttempted,false);
});
test('uncertain activation remains protected from a second send',async t=>{
 const f=fixture(t),native=f.native;let attempts=0;
 f.native=async action=>{if(action==='activate-compact-menu'){attempts++;throw new Error('desktop_process_timeout');}return native(action);};
 assert.equal((await f.engine.scanOne('source')).status,'compact_unconfirmed');assert.equal((await f.engine.scanOne('source')).requiresReview,true);assert.equal(attempts,1);assert.equal(f.goal.status,'blocked');
});
test('a native refusal immediately before Enter is retryable and never treated as delivered',async t=>{
 const f=fixture(t),native=f.native;
 f.native=async action=>{if(action==='activate-compact-menu')throw Object.assign(new Error('selected_chat_changed'),{commandAttempted:false,safeToRetry:true});return native(action);};
 assert.equal((await f.engine.scanOne('source')).status,'deferred');assert.equal(f.saved().commandAttempted,false);
 f.native=native;assert.equal((await f.engine.scanOne('source')).status,'recovered');
});
for(const attempted of [false,true])test('a dead worker '+(attempted?'after':'before')+' the activation boundary '+(attempted?'requires review':'can be recovered by the next scan'),async t=>{
 const f=fixture(t),modulePath=path.resolve(__dirname,'../lib/recovery.cjs');
 const code='const {Recovery}=require('+JSON.stringify(modulePath)+');const defaults='+JSON.stringify(defaults)+';const s='+JSON.stringify(f.snapshot)+',g='+JSON.stringify(f.goal)+';new Recovery({...defaults,enabled:true},'+JSON.stringify(f.root)+',{read:async()=>s,goal:()=>g,log:()=>{},compact:async(s,c,o)=>{'+(attempted?'await o.onCommandAttempt();':'')+'process.exit(0);}}).scanOne("source");';
 const child=spawnSync(process.execPath,['-e',code],{windowsHide:true,encoding:'utf8'});assert.equal(child.status,0,child.stderr);
 assert.equal(f.pending()?.turnId,'failure');
 assert.equal(f.saved().status,attempted?'command_pending':'preparing_command');
 const result=await f.engine.scanOne('source');assert.equal(result.status,attempted?'compact_unconfirmed':'recovered');assert.equal(f.calls.filter(c=>c.action==='activate-compact-menu').length,attempted?0:1);
});
for(const attempted of [false,true])test('a dead worker '+(attempted?'after':'before')+' Goal resume dispatch '+(attempted?'is reconciled without resending':'can resume the original Goal'),async t=>{
 const f=fixture(t),{readTask,taskFile}=require('../lib/task-state.cjs'),modulePath=path.resolve(__dirname,'../lib/recovery.cjs');f.snapshot.turns.unshift({id:'compact',status:'completed',items:[{type:'contextCompaction'}]});
 const code='const {Recovery}=require('+JSON.stringify(modulePath)+');const defaults='+JSON.stringify(defaults)+';const s='+JSON.stringify(f.snapshot)+',g='+JSON.stringify(f.goal)+';new Recovery({...defaults,enabled:true},'+JSON.stringify(f.root)+',{read:async()=>s,goal:()=>g,log:()=>{},goalTest:async()=>({passed:true}),resume:async(s,c,o)=>{'+(attempted?'await o.onCommandAttempt({channel:"native"});':'')+'process.exit(0);}}).scanOne("source");';
 const child=spawnSync(process.execPath,['-e',code],{windowsHide:true,encoding:'utf8'});assert.equal(child.status,0,child.stderr);assert.equal(f.saved().status,'resume_pending');const task=readTask(taskFile(f.root,['source','failure'].join(String.fromCharCode(10))));assert.equal(task.phase,'resume_pending');assert.equal(task.pauseReceipt.resumeAttempted,attempted);
 const result=await f.engine.scanOne('source');assert.equal(result.status,attempted?'resume_unconfirmed':'recovered');assert.equal(f.calls.filter(call=>call.action==='resume').length,attempted?0:1);assert.equal(f.goal.goal_id,'original');
});
