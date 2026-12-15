const test=require('node:test'),assert=require('node:assert/strict');
const desktop=require('../lib/desktop.cjs');
const snapshot={thread:{id:'business',title:'Business'}};
const receipt={menuOpened:true,inputTick:10,title:'Business',ownedCommand:'/compact'};
function fixture(){
 const actions=[],calls=[];
 const native=async(action,title,config,guard)=>{actions.push(action);calls.push({action,title,guard});if(action==='inspect'||action==='check-composer'||action==='wait-target')return {title:'Business',hasDraft:false};if(action==='wait-main')return {mainReady:true};return receipt;};
 const app={call:async(method,args)=>{actions.push('navigate');assert.equal(method,'navigate_to_codex_page');assert.deepEqual(args,{threadId:'business'});}};
 return {actions,calls,native,app};
}
test('Compact uses only native Windows actions, checks the selected chat and commits one activation',async()=>{
 const f=fixture();let committed=0;
 await desktop.command(f.app,snapshot,{},'compact',{nativeImpl:f.native,agentImpl:()=>{throw new Error('agent_desktop_must_not_run');},onCommandAttempt:()=>committed++});
 assert.deepEqual(f.actions,['show','wait-main','navigate','wait-target','check-composer','open-compact-menu','compact-menu-state','activate-compact-menu']);
 assert.deepEqual(f.calls.find(x=>x.action==='wait-target').guard,{requireComposer:true});
 assert.equal(f.calls.find(x=>x.action==='check-composer').title,'Business');assert.equal(committed,1);
});
test('native selected-composer reads retry with a configured interval and one navigation',async()=>{
 const f=fixture(),waits=[];let checks=0;
 const native=async(...args)=>{if(args[0]==='check-composer'&&++checks<3)throw new Error('composer_not_unique');return f.native(...args);};
 const result=await desktop.prepare(f.app,snapshot,{composerRetryAttempts:3,composerRetryIntervalSeconds:4},{nativeImpl:native,wait:async ms=>waits.push(ms)});
 assert.equal(result.composerAttempts,3);assert.equal(f.actions.filter(x=>x==='navigate').length,1);assert.deepEqual(waits,[4000,4000]);
});
test('native Goal resume does not read the composer, input state, or invoke agent-desktop',async()=>{
 const f=fixture();
 await desktop.command(f.app,snapshot,{},'resume',{nativeImpl:async(...args)=>{assert.ok(['show','wait-main','wait-target','resume-goal'].includes(args[0]));return f.native(...args);},agentImpl:()=>{throw new Error('agent_desktop_must_not_run');}});
 assert.deepEqual(f.actions,['show','wait-main','navigate','wait-target','resume-goal']);assert.equal(f.calls.at(-1).title,'Business');
 assert.deepEqual(f.calls.find(x=>x.action==='wait-target').guard,{requireComposer:false});
});
test('an unavailable main window stops recovery before chat navigation',async()=>{
 const f=fixture(),actions=[];const native=async(...args)=>{actions.push(args[0]);if(args[0]==='wait-main')throw Object.assign(new Error('chat_document_unavailable'),{safeToRetry:true,commandAttempted:false});return f.native(...args);};
 await assert.rejects(desktop.command(f.app,snapshot,{},'compact',{nativeImpl:native}),/chat_document_unavailable/);
 assert.deepEqual(actions,['show','wait-main']);assert.deepEqual(f.actions,['show']);
});
test('native Compact refuses an invalid menu receipt before activation',async()=>{
 assert.equal(typeof desktop.selectCompactUsingNative,'function');
 for(const invalid of [{...receipt,title:'Another'},{...receipt,inputTick:undefined},{...receipt,menuOpened:false}]){
  const f=fixture();await assert.rejects(desktop.selectCompactUsingNative('Business',{},invalid,f.native),/compact_menu_receipt_invalid/);assert.deepEqual(f.actions,[]);
 }
});
test('a native uncertain activation is neither repeated nor cleaned up',async()=>{
 assert.equal(typeof desktop.compactUsingNative,'function');const f=fixture();let attempts=0;
 const native=async(...args)=>{if(args[0]==='activate-compact-menu'){attempts++;throw Object.assign(new Error('compact_delivery_unknown'),{commandAttempted:true});}return f.native(...args);};
 await assert.rejects(desktop.compactUsingNative('Business',{},native),e=>e.commandAttempted===true&&e.safeToRetry===false);
 assert.equal(attempts,1);assert.ok(!f.actions.includes('cancel-compact-menu'));
});
test('actual drafts and a switched chat never cause retry or activation',async()=>{
 for(const reason of ['draft_present','selected_chat_changed']){
  const f=fixture(),waits=[];await assert.rejects(desktop.prepare(f.app,snapshot,{}, {nativeImpl:async(...args)=>{if(args[0]==='check-composer')throw new Error(reason);return f.native(...args);},wait:async ms=>waits.push(ms)}),new RegExp(reason));
  assert.deepEqual(waits,[]);assert.ok(!f.actions.includes('activate-compact-menu'));
 }
});
test('resume control lookup retries at intervals only when native confirms no invocation',async()=>{
 const f=fixture(),waits=[];let attempts=0;
 const native=async(...args)=>{if(args[0]==='resume-goal'&&++attempts<3)throw Object.assign(new Error('resume_button_not_unique'),{safeToRetry:true,commandAttempted:false});return f.native(...args);};
 const result=await desktop.command(f.app,snapshot,{composerRetryAttempts:3,composerRetryIntervalSeconds:2},'resume',{nativeImpl:native,wait:async ms=>waits.push(ms)});
 assert.equal(attempts,3);assert.equal(result.resumeAttempts,3);assert.deepEqual(waits,[2000,2000]);assert.equal(f.actions.filter(x=>x==='navigate').length,1);
});
test('missing delivery evidence or a switched chat cannot enter resume retries',async()=>{
 for(const error of [Object.assign(new Error('resume_button_not_unique'),{safeToRetry:true}),Object.assign(new Error('selected_chat_changed'),{safeToRetry:true,commandAttempted:false})]){
  const f=fixture(),waits=[];let attempts=0;
  await assert.rejects(desktop.command(f.app,snapshot,{},'resume',{nativeImpl:async(...args)=>{if(args[0]==='resume-goal'){attempts++;throw error;}return f.native(...args);},wait:async ms=>waits.push(ms)}));assert.equal(attempts,1);assert.deepEqual(waits,[]);
 }
});
test('the default retry delay really waits two seconds rather than immediately repeating the API',async()=>{
 const f=fixture();let attempts=0;const started=Date.now();
 await desktop.prepare(f.app,snapshot,{}, {nativeImpl:async(...args)=>{if(args[0]==='check-composer'&&++attempts===1)throw new Error('composer_not_unique');return f.native(...args);}});
 // Allow 100 ms of clock/timer rounding; production still requests 2000 ms.
 assert.equal(attempts,2);assert.ok(Date.now()-started>=1900);
});
