const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),os=require('node:os');
const {spawn}=require('node:child_process');
const {appendHookRecord,readHookRecords,hookErrorCode}=require('../lib/hook-records.cjs');

function fixture(t){
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'GTAM-hook-records-'));
 const config=path.join(root,'config.json');
 fs.writeFileSync(config,JSON.stringify({enabled:true,stopHookEnabled:true,postModelRequestHookEnabled:true,triggerPatterns:['MATCH']}));
 t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 return {root,env:{...process.env,CODEX_HOME:root,COMPACT_TRIGGER_CONFIG:config,COMPACT_TRIGGER_DATA:root,COMPACT_TRIGGER_DRY_RUN:'',CODEX_APP_TOOLS_PIPE_PATH:'',CODEX_THREAD_ID:''}};
}
function run(f,mode,payload,{launcher=false,dryRun=false}={}){
 const args=launcher?['-NoProfile','-ExecutionPolicy','Bypass','-File',path.resolve(__dirname,'../hooks/stop.ps1'),'-Mode',mode.slice(2)]:[path.resolve(__dirname,'../bin/recover.cjs'),mode];
 return new Promise((resolve,reject)=>{
  const child=spawn(launcher?'powershell.exe':process.execPath,args,{windowsHide:true,env:{...f.env,COMPACT_TRIGGER_DRY_RUN:dryRun?'1':''},stdio:['pipe','pipe','pipe']});
  let stderr='';child.stderr.on('data',bytes=>stderr+=bytes);child.on('error',reject);
  child.on('close',code=>resolve({code,stderr}));child.stdin.end(JSON.stringify(payload));
 });
}

test('Hook records retain completion metadata and exclude payloads and error text',t=>{
 const f=fixture(t),event={threadId:'source',event:'Stop',status:'failed',finishedAt:'2026-12-07T02:00:00Z',error:'secret',payload:{message:'private'}};
 appendHookRecord(event,f.root);
 assert.deepEqual(readHookRecords(f.root),[{threadId:'source',event:'Stop',status:'failed',finishedAt:event.finishedAt}]);
 assert.equal(appendHookRecord({...event,threadId:undefined},f.root),false);
 assert.equal(readHookRecords(f.root).length,1);
});

test('Hook labels extract HTTP and named codes without retaining error bodies',()=>{
 for(const code of [401,403,429,502,503,504,599])assert.equal(hookErrorCode({error:{statusCode:code}},'PostModelRequest'),String(code));
 assert.equal(hookErrorCode({error:{code:'Rate_LIMIT'}},'PostModelRequest'),'Rate_LIMIT');
 assert.equal(hookErrorCode({error:{message:'{"error":{"code":"rate_limit_exceeded","status":429}}'}},'PostModelRequest'),'429 · rate_limit_exceeded');
 assert.equal(hookErrorCode({error:'stream disconnected before completion'},'PostModelRequest'),'stream_disconnected');
 assert.equal(hookErrorCode({last_assistant_message:'unexpected status 503 Service Unavailable, private text'},'Stop'),'503');
 assert.equal(hookErrorCode({last_assistant_message:'request failed: ECONNRESET'},'Stop'),'ECONNRESET');
 assert.equal(hookErrorCode({error:{code:'<script>',message:'private text'}},'PostModelRequest'),undefined);
});

test('the actual failed-request Hook persists its error code with the completion',{timeout:15000},async t=>{
 const f=fixture(t),config=JSON.parse(fs.readFileSync(f.env.COMPACT_TRIGGER_CONFIG,'utf8'));
 config.postModelRequestHookEnabled=false;fs.writeFileSync(f.env.COMPACT_TRIGGER_CONFIG,JSON.stringify(config));
 const result=await run(f,'--post-model-request',{session_id:'source',status:'failed',turn_id:'turn',error:{statusCode:503,message:'private failure'}});
 assert.equal(result.code,0,result.stderr);
 assert.equal(readHookRecords(f.root)[0].errorCode,'503');
 assert.ok(!JSON.stringify(readHookRecords(f.root)).includes('private failure'));
});

test('a disabled network match is recorded with its category even when service has the same text',{timeout:15000},async t=>{
 const f=fixture(t),file=f.env.COMPACT_TRIGGER_CONFIG;
 const config=JSON.parse(fs.readFileSync(file,'utf8'));
 const triggerPatterns=['stream disconnected'];
 config.exceptionPolicies={network:{triggerPatterns},service:{enabled:true,triggerPatterns}};
 fs.writeFileSync(file,JSON.stringify(config));
 const message='stream disconnected before completion: Upstream service temporarily unavailable';
 const payload={session_id:'source',turn_id:'turn',hook_event_name:'PostModelRequest',status:'failed',error:{message}};
 const result=await run(f,'--post-model-request',payload);
 assert.equal(result.code,0,result.stderr);
 const [row]=readHookRecords(f.root);
 assert.equal(row.errorCode,'stream_disconnected');
 assert.equal(row.status,'network_disabled');
 assert.equal(JSON.parse(fs.readFileSync(path.join(f.root,'post-model-request-last.json'))).status,row.status);
 assert.equal(fs.existsSync(path.join(f.root,'context.json')),false);
 const {readTestResults}=require('../lib/test-results.cjs');
 for(const [language,label] of [['zh-CN','网络断连已关闭'],['zh-TW','網路中斷已關閉'],['en-US','Network disconnection disabled']]){
  const [entry]=readTestResults(f.root,'source',{language}).history;
  assert.equal(entry.result,label);
 }
});

test('actual Hook workers record ignored events and processing failures',{timeout:30000},async t=>{
 const f=fixture(t),payload={session_id:'source',turn_id:'turn',last_assistant_message:'unrelated private text'};
 const started=Date.now();
 const result=await run(f,'--stop',payload);assert.equal(result.code,0,result.stderr);
 let rows=readHookRecords(f.root);assert.equal(rows.length,1);
 for(const row of rows){assert.equal(row.threadId,'source');assert.equal(row.event,'Stop');assert.equal(row.status,'no_match');assert.ok(Date.parse(row.finishedAt)>=started);}
 const {openTestResults}=require('../lib/test-results.cjs');
 const panel=await openTestResults({call:async()=>({status:'queued'})},f.root,'source',{language:'en-US'});
 fs.mkdirSync(path.join(f.root,'context.json'));
 const failed=await run(f,'--stop',{...payload,last_assistant_message:'MATCH'});
 assert.equal(failed.code,1);rows=readHookRecords(f.root);assert.equal(rows.length,2);assert.equal(rows.at(-1).status,'failed');
 assert.ok(Date.parse(rows.at(-1).finishedAt)>=Date.parse(rows[0].finishedAt));
 const markdown=fs.readFileSync(panel.path,'utf8');assert.equal((markdown.match(/^\| Stop \|/gmu)||[]).length,2);
 assert.ok(!JSON.stringify(rows).includes('private'));
});

test('concurrent Hook completion appends retain every complete record',{timeout:15000},async t=>{
 const f=fixture(t),module=path.resolve(__dirname,'../lib/hook-records.cjs');
 const script="require(process.argv[1]).appendHookRecord({threadId:'source',event:'Stop',status:'no_match',finishedAt:new Date().toISOString()},process.argv[2]);";
 const results=await Promise.all(Array.from({length:8},()=>new Promise((resolve,reject)=>{
  const child=spawn(process.execPath,['-e',script,module,f.root],{windowsHide:true,env:f.env,stdio:['ignore','ignore','pipe']});
  let stderr='';child.stderr.on('data',bytes=>stderr+=bytes);
  child.on('error',reject);child.on('close',code=>resolve({code,stderr}));
 })));
 assert.ok(results.every(result=>result.code===0),JSON.stringify(results));assert.equal(readHookRecords(f.root).length,8);
});

test('the Windows launcher filters successful PostModelRequest completion and dry runs stay isolated',{skip:process.platform!=='win32',timeout:30000},async t=>{
 const f=fixture(t),payload={session_id:'source',hook_event_name:'PostModelRequest',status:'completed',request_id:'request',error:'private'};
 assert.equal((await run(f,'--post-model-request',payload,{launcher:true})).code,0);
 assert.deepEqual(readHookRecords(f.root),[]);
 assert.equal((await run(f,'--post-model-request',payload,{launcher:true,dryRun:true})).code,0);
 assert.deepEqual(readHookRecords(f.root),[]);
 assert.equal(JSON.parse(fs.readFileSync(path.join(f.root,'dry-run-result.json'))).status,'no_match');
});

test('actual request Hooks filter success, cancellation and incomplete payloads before recording',{timeout:30000},async t=>{
 const f=fixture(t);
 for(const status of ['completed','cancelled',undefined]){
  const threadId='source';
  const result=await run(f,'--post-model-request',{session_id:threadId,turn_id:'turn',status,error:{statusCode:503,message:'unused error'}});
  assert.equal(result.code,0,result.stderr);
  assert.deepEqual(readHookRecords(f.root,threadId),[]);
 }
 assert.equal(fs.existsSync(path.join(f.root,'context.json')),false);
 assert.equal(fs.existsSync(path.join(f.root,'post-model-request-last.json')),false);
});

test('an unmatched failed request retains its rule result',{timeout:15000},async t=>{
 const f=fixture(t),payload={session_id:'source',turn_id:'turn',status:'failed',error:'unrelated failure'};
 const result=await run(f,'--post-model-request',payload);
 assert.equal(result.code,0,result.stderr);
 assert.equal(readHookRecords(f.root,'source')[0].status,'no_match');
 assert.equal(fs.existsSync(path.join(f.root,'context.json')),false);
});

test('a stale Hook worker cannot append completion history',{timeout:20000},async t=>{
 const f=fixture(t);
 fs.writeFileSync(path.join(f.root,'writer.json'),JSON.stringify({schemaVersion:1,phase:'ready',writerVersion:'0.99.0',generation:'fixture'}));
 const result=await run(f,'--stop',{session_id:'source',last_assistant_message:'MATCH'});
 assert.equal(result.code,1);assert.match(result.stderr,/writer_version_mismatch/u);assert.deepEqual(readHookRecords(f.root),[]);
});
