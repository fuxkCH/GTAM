const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {appendRecord}=require('../lib/test-records.cjs');
const {openTestResults,resultPaths,testResultsTool,readTestResults}=require('../lib/test-results.cjs');

function fixture(t){
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'GTAM-test-results-'));
 t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 const calls=[],app={call:async(method,args)=>{calls.push({method,args});return {status:'queued'};}};
 return {root,app,calls};
}
function record(root,sourceThreadId,threadId,result,time='2026-12-07T02:04:06Z'){
 appendRecord({type:'test',sourceThreadId,threadId,finishedAt:time,at:time,result:{threadId,...result}},root);
}
test('the right panel contains only the selected thread times and outcomes',async t=>{
 const f=fixture(t);
 record(f.root,'source','test-1',{passed:false,validity:'valid',answer:'29',proofHash:'wrong'});
 record(f.root,'other','test-2',{passed:true,validity:'valid'},'2026-12-07T02:05:06Z');
 record(f.root,'source','test-3',{passed:false,validity:'invalid',reason:'test_no_reply'},'2026-12-07T02:06:06Z');
 const result=await openTestResults(f.app,f.root,'source',{language:'zh-CN',timeZone:'UTC'});
 const text=fs.readFileSync(result.path,'utf8');
 assert.match(text,/GTAM 测试记录/u);assert.match(text,/2026-12-07 02:04:06 \| 答案 29：未通过/u);
 assert.match(text,/2026-12-07 02:06:06 \| 未完成/u);
 assert.doesNotMatch(text,/02:05:06|test-1|预期答案/u);
 assert.ok(text.indexOf('02:06:06')<text.indexOf('02:04:06'));
 assert.deepEqual(f.calls,[{method:'open_in_codex',args:{target:{type:'file',path:result.path},threadId:'source',placement:'right'}}]);
});

test('test answers and Hook completions share a descending history with ten recent rows',async t=>{
 const f=fixture(t),{appendHookRecord}=require('../lib/hook-records.cjs');
 for(let minute=0;minute<12;minute++){
  const finishedAt='2026-12-07T02:'+String(minute).padStart(2,'0')+':00Z';
  if(minute%2)appendHookRecord({threadId:'source',event:'Stop',finishedAt,status:minute===11?'failed':'no_match'},f.root);
  else record(f.root,'source','test-'+minute,{passed:true,validity:'valid',answer:'21'},finishedAt);
 }
 appendHookRecord({threadId:'other',event:'PostModelRequest',finishedAt:'2026-12-07T03:00:00Z',status:'failed'},f.root);
 const data=readTestResults(f.root,'source',{language:'zh-CN',timeZone:'UTC'});
 assert.equal(data.history.length,12);assert.equal(data.recentLimit,10);
 assert.equal(data.history[0].event,'Stop');assert.equal(data.history[0].result,'失败');
 assert.equal(data.history[1].event,'智商测试');assert.equal(data.history[1].result,'答案 21：通过');
 assert.equal(data.history.at(-1).time,'2026-12-07 02:00:00');
 const opened=await openTestResults(f.app,f.root,'source',{language:'zh-CN',timeZone:'UTC'});
 const markdown=fs.readFileSync(opened.path,'utf8'),[recent,older]=markdown.split('<details>');
 assert.equal((recent.match(/^\| (?:Stop|智商测试) \|/gmu)||[]).length,10);
 assert.equal((older.match(/^\| (?:Stop|智商测试) \|/gmu)||[]).length,2);
 assert.match(older,/<summary>更早记录（2）<\/summary>/u);
 assert.doesNotMatch(markdown,/PostModelRequest|03:00:00/u);
});

test('Hook-only history opens on demand and answer markup is escaped in Markdown',async t=>{
 const f=fixture(t),{appendHookRecord}=require('../lib/hook-records.cjs');
 appendHookRecord({threadId:'source',event:'PostModelRequest',finishedAt:'2026-12-07T02:07:00Z',status:'no_match'},f.root);
 const first=await openTestResults(f.app,f.root,'source',{language:'en-US'});
 assert.match(fs.readFileSync(first.path,'utf8'),/Model request/u);
 record(f.root,'source','test-1',{passed:false,validity:'valid',answer:'<img src=x onerror=alert(1)> | **x**\nnext'});
 const opened=await openTestResults(f.app,f.root,'source',{language:'en-US'}),text=fs.readFileSync(opened.path,'utf8');
 assert.match(text,/&lt;img/u);assert.doesNotMatch(text,/<img|\*\*x\*\*/u);
 assert.equal(readTestResults(f.root,'missing').history.length,0);
 record(f.root,'source','test-literal',{passed:false,validity:'valid',answer:'$& {outcome}'});
 assert.ok(readTestResults(f.root,'source',{language:'en-US'}).history.some(row=>row.result==='Answer $& {outcome}: Failed'));
});
test('automatic updates reuse one file without reopening the panel after restart',async t=>{
 const f=fixture(t);record(f.root,'source','test-1',{passed:true,validity:'valid'});
 const first=await openTestResults(f.app,f.root,'source',{automatic:true});
 record(f.root,'source','test-2',{passed:false,validity:'valid'},'2026-12-07T02:06:06Z');
 const second=await openTestResults(f.app,f.root,'source',{automatic:true});
 assert.equal(first.path,second.path);assert.equal(f.calls.length,1);assert.match(fs.readFileSync(first.path,'utf8'),/未通过/u);
 await openTestResults(f.app,f.root,'source');assert.equal(f.calls.length,2);
});
test('failed panel opening retains the record and the next update retries the opening',async t=>{
 const f=fixture(t);record(f.root,'source','test-1',{passed:true,validity:'valid'});
 const failing={call:async()=>{throw new Error('app_tools_pipe_unavailable');}};
 await assert.rejects(openTestResults(failing,f.root,'source',{automatic:true}),/app_tools_pipe_unavailable/u);
 assert.ok(fs.existsSync(resultPaths(f.root,'source').markdown));
 await openTestResults(f.app,f.root,'source',{automatic:true});assert.equal(f.calls.length,1);
});
test('replayed sealed results retain their original test time and do not duplicate rows',async t=>{
 const f=fixture(t),value={passed:true,validity:'valid',proofHash:'same-proof'};
 record(f.root,'source','test-1',value);record(f.root,'source','test-1',value,'2026-12-07T02:09:06Z');
 const result=await openTestResults(f.app,f.root,'source',{timeZone:'UTC'}),text=fs.readFileSync(result.path,'utf8');
 assert.equal((text.match(/\| 通过 \|/gu)||[]).length,1);assert.match(text,/02:04:06/u);assert.doesNotMatch(text,/02:09:06/u);
});
test('a committed group inspection result is associated with its target and survives reopen',async t=>{
 const f=fixture(t),result={passed:true,validity:'valid',proofHash:'committed',threadId:'test-1'};
 record(f.root,'representative','test-1',result);
 await openTestResults(f.app,f.root,'member',{automatic:true,state:{test:result,inspectionGroup:{representativeId:'representative'}}});
 const opened=await openTestResults(f.app,f.root,'member',{timeZone:'UTC'});
 assert.match(fs.readFileSync(opened.path,'utf8'),/02:04:06 \| 通过/u);
 assert.deepEqual(readTestResults(f.root,'member',{timeZone:'UTC'}).rows,[{time:'2026-12-07 02:04:06',outcome:'passed'}]);
 await openTestResults(f.app,f.root,'unrelated',{automatic:true,state:{test:{...result,proofHash:'uncommitted'},inspectionGroup:{representativeId:'representative'}}});
 assert.equal(fs.existsSync(resultPaths(f.root,'unrelated').markdown),false);
});
test('empty history is readable on demand and never auto-opens for a missing test',async t=>{
 const f=fixture(t);await openTestResults(f.app,f.root,'source',{automatic:true});assert.equal(f.calls.length,0);
 const result=await openTestResults(f.app,f.root,'source',{language:'en-US'});assert.match(fs.readFileSync(result.path,'utf8'),/No events/u);
 const tool=testResultsTool('en-US');assert.equal(tool.name,'gtam_test_results_open');assert.deepEqual(tool.inputSchema.required,['threadId']);
 assert.throws(()=>resultPaths(f.root,''),/thread/u);
 assert.ok(resultPaths(f.root,'../../outside').markdown.startsWith(path.join(f.root,'test-results')));
});
