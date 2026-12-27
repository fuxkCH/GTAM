const test=require('node:test'),assert=require('node:assert/strict');
const {prepare,command}=require('../lib/desktop.cjs');
const snapshot={thread:{id:'business',title:'Business'}},ready={title:'Business',hasDraft:false,idleMs:0,inputTick:10};
test('composer ambiguity exhausts its configured bound after target navigation without dispatch',async()=>{
 let attempts=0;const waits=[];
 await assert.rejects(prepare({call:async()=>{}},snapshot,{composerRetryAttempts:3,composerRetryIntervalSeconds:2},{nativeImpl:async action=>{if(action==='check-composer'){attempts++;throw new Error('composer_not_unique');}return ready;},wait:async ms=>waits.push(ms)}),e=>e.message==='composer_not_unique'&&e.composerAttempts===3&&e.commandAttempted===false);
 assert.equal(attempts,3);assert.deepEqual(waits,[2000,2000]);
});
test('the target page readiness wait is a single gate before composer retries',async()=>{
 const calls=[];let checks=0;const waits=[];
 const result=await prepare({call:async()=>{calls.push('navigate');}},snapshot,{composerRetryAttempts:3,composerRetryIntervalSeconds:2},{nativeImpl:async action=>{calls.push(action);if(action==='check-composer'&&++checks===1)throw new Error('composer_not_unique');return ready;},wait:async ms=>waits.push(ms)});
 assert.equal(result.composerAttempts,2);assert.deepEqual(calls,['wait-main','navigate','wait-target','check-composer','check-composer']);assert.deepEqual(waits,[2000]);
});
test('the target draft is checked after navigation and before Compact dispatch',async()=>{
 const calls=[];await assert.rejects(command({call:async()=>{}},snapshot,{},'compact',{nativeImpl:async action=>{calls.push(action);return action==='show'?{}:{...ready,hasDraft:true};}}),/draft_present/);
 assert.deepEqual(calls,['show','wait-main','wait-target','check-composer']);
});
test('the target conversation readiness gate runs before composer lookup or Compact dispatch',async()=>{
 const calls=[];await assert.rejects(command({call:async()=>{}},snapshot,{},'compact',{nativeImpl:async action=>{calls.push(action);if(action==='wait-target')throw Object.assign(new Error('chat_document_unavailable'),{safeToRetry:true,commandAttempted:false});return ready;}}),e=>e.message==='chat_document_unavailable'&&e.commandAttempted===false);
 assert.deepEqual(calls,['show','wait-main','wait-target']);
});
test('composer retry defaults and overrides are validated before desktop work',t=>{
 const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),{config}=require('../lib/runtime.cjs');
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'compact-retry-config-')),file=path.join(root,'config.json'),previous=process.env.COMPACT_TRIGGER_CONFIG;
 t.after(()=>{if(previous===undefined)delete process.env.COMPACT_TRIGGER_CONFIG;else process.env.COMPACT_TRIGGER_CONFIG=previous;fs.rmSync(root,{recursive:true,force:true});});
 process.env.COMPACT_TRIGGER_CONFIG=file;fs.writeFileSync(file,'{}');assert.equal(config().composerRetryAttempts,5);assert.equal(config().composerRetryIntervalSeconds,2);
 fs.writeFileSync(file,JSON.stringify({composerRetryAttempts:2,composerRetryIntervalSeconds:4}));assert.equal(config().composerRetryAttempts,2);assert.equal(config().composerRetryIntervalSeconds,4);
 for(const invalid of [{composerRetryAttempts:0},{composerRetryAttempts:1.5},{composerRetryIntervalSeconds:0},{composerRetryIntervalSeconds:-1}]){fs.writeFileSync(file,JSON.stringify(invalid));assert.throws(config,/invalid_composer_retry_configuration/);}
});
test('Goal resume delivery errors are not retried by the desktop executor',async()=>{
 let attempts=0;await assert.rejects(command({call:async()=>{}},snapshot,{},'resume',{nativeImpl:async action=>{if(action==='resume-goal'){attempts++;throw Object.assign(new Error('resume_confirmation_not_unique'),{commandAttempted:true,safeToRetry:false});}return {};}}),e=>e.commandAttempted===true&&e.safeToRetry===false);assert.equal(attempts,1);
});
test('Goal resume persists its intent before Win32 dispatch and a failed intent prevents dispatch',async()=>{
 for(const fail of [false,true]){const calls=[];const result=command({call:async()=>{}},snapshot,{},'resume',{onCommandAttempt:async()=>{calls.push('intent');if(fail)throw new Error('intent_failed');},nativeImpl:async action=>{calls.push(action);return {};}});
  if(fail){await assert.rejects(result,/intent_failed/u);assert.deepEqual(calls,['show','wait-main','wait-target','intent']);}else{await result;assert.deepEqual(calls,['show','wait-main','wait-target','intent','resume-goal']);}
 }
});
test('keyboard activity in another program does not block preparation or bounded retries',async()=>{
 let checks=0;const waits=[];
 const result=await prepare({call:async()=>{}},snapshot,{}, {nativeImpl:async action=>{if(action==='check-composer'&&++checks===1)throw new Error('composer_not_unique');return {...ready,inputInCodex:false,inputTick:10+checks};},wait:async ms=>waits.push(ms)});
 assert.equal(result.composerAttempts,2);assert.deepEqual(waits,[2000]);
});
test('a Codex draft remains protected while another program has focus',async()=>{
 await assert.rejects(prepare({call:async()=>{}},snapshot,{}, {nativeImpl:async()=>({...ready,hasDraft:true,inputInCodex:false})}),/draft_present/);
});
test('Codex non-text key activity and a changing input tick do not delay an empty composer',async()=>{
 let tick=0;await prepare({call:async()=>{}},snapshot,{}, {nativeImpl:async action=>({...ready,inputInCodex:true,inputTick:action==='check-composer'?++tick:tick})});assert.equal(tick,1);
});

for(const action of ['compact','resume'])test('archiving during desktop readiness prevents '+action+' navigation',async()=>{
 let archived=false,navigations=0,commands=0;
 await assert.rejects(command({call:async()=>{navigations++;}},snapshot,{},action,{
  beforeAction:async()=>{if(archived)throw new Error('thread_archived');},
  nativeImpl:async name=>{if(name==='wait-main')archived=true;if(name==='resume-goal'||name==='compact')commands++;return ready;}
 }),/thread_archived/);
 assert.equal(navigations,0);
 assert.equal(commands,0);
});
