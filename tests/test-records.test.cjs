const test=require("node:test"),assert=require("node:assert/strict");
const fs=require("node:fs"),os=require("node:os"),path=require("node:path");
const {appendRecord,findRecord,recordPaths,pendingTestRecords}=require("../lib/test-records.cjs");
function fixture(t) {const root=fs.mkdtempSync(path.join(os.tmpdir(),"compact-records-"));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));return root;}
const context={sourceThreadId:"business",settingsHash:"settings-a",model:"model",reasoningEffort:"max"};
const event={type:"test",at:"2026-12-06T03:25:08.073Z",threadId:"temporary",...context,result:{threadId:"temporary",passed:true,answer:"21颗",model:"model",reasoningEffort:"max",transcriptHash:"verified"}};
test("durable local records retain time, result and deletion status in UTF-8 Markdown",t=>{
 const root=fixture(t);appendRecord(event,root);
 appendRecord({type:"cleanup",at:"2026-12-06T03:25:10Z",threadId:"temporary",...context,deleted:true},root);
 const files=recordPaths(root),text=fs.readFileSync(files.markdown,"utf8");
 assert.match(text,/2026-12-06 11:25:08/u);assert.ok(text.includes("21颗"));assert.ok(text.includes("通过"));assert.ok(text.includes("聊天已删除"));
 const saved=findRecord("temporary",context,root);assert.deepEqual(saved.result,event.result);assert.equal(saved.deleted,true);
 assert.equal(findRecord("temporary",{...context,settingsHash:"another-settings"},root),undefined);
 assert.equal(findRecord("temporary",{...context,sourceThreadId:"another-business"},root),undefined);
});
test("record text cannot add Markdown table rows or raw HTML",t=>{
 const root=fixture(t);appendRecord({...event,result:{...event.result,answer:"21|<tag>\nnew row"}},root);
 const text=fs.readFileSync(recordPaths(root).markdown,"utf8");assert.ok(text.includes("21\\|&lt;tag&gt;<br>new row"));assert.ok(!text.includes("<tag>"));
});
test("a failed document write is reported to the caller",t=>{
 const root=fixture(t);fs.mkdirSync(recordPaths(root).markdown,{recursive:true});assert.throws(()=>appendRecord(event,root));assert.equal(findRecord("temporary",context,root),undefined);
});
test("the readable Markdown is flushed before the final reusable journal entry",t=>{
 const root=fixture(t),files=recordPaths(root),calls=[],sync=fs.fsyncSync,open=fs.openSync,close=fs.closeSync,handles=new Map();
 t.mock.method(fs,'openSync',(file,...args)=>{const fd=open(file,...args);handles.set(fd,String(file));return fd;});t.mock.method(fs,'fsyncSync',fd=>{calls.push(handles.get(fd));return sync(fd);});t.mock.method(fs,'closeSync',fd=>{handles.delete(fd);return close(fd);});
 appendRecord(event,root);assert.equal(calls.at(-1),files.journal);assert.ok(calls.indexOf(files.markdown)<calls.indexOf(files.journal));assert.deepEqual(findRecord('temporary',context,root).result,event.result);
});
test("a malformed or unfinished journal stays byte-for-byte and cannot be appended into a valid record",t=>{
 for(const raw of [JSON.stringify(event).slice(0,-1),JSON.stringify(event)+'\n{partial\n']){const root=fixture(t),files=recordPaths(root);fs.writeFileSync(files.journal,raw);const before=fs.readFileSync(files.journal);assert.throws(()=>appendRecord(event,root),/test_journal_/u);assert.throws(()=>findRecord('temporary',context,root),/test_journal_/u);assert.deepEqual(fs.readFileSync(files.journal),before);assert.equal(fs.existsSync(files.markdown),false);}
});
test("10000 historical results remain readable and a new durable append stays within the scan response baseline",t=>{
 const root=fixture(t),files=recordPaths(root),rows=Array.from({length:10000},(_,index)=>({...event,threadId:'history-'+index}));fs.writeFileSync(files.journal,rows.map(value=>JSON.stringify(value)).join('\n')+'\n');
 const started=performance.now();assert.equal(findRecord('history-9999',context,root).result.passed,true);appendRecord(event,root);assert.deepEqual(findRecord('temporary',context,root).result,event.result);assert.ok(performance.now()-started<15000);assert.equal(fs.readFileSync(files.journal,'utf8').trim().split('\n').length,10001);
});
test("pending model occupancy comes from exact creation and lifecycle records, not worker liveness",t=>{
 const root=fixture(t),created={...event,type:'created',createdBy:'compact-on-trigger',callerThreadId:'caller',promptHash:'prompt'};delete created.result;appendRecord(created,root);assert.equal(pendingTestRecords(root).length,1);
 appendRecord({...created,type:'test',result:{lifecycle:'timeout_unknown'}},root);assert.equal(pendingTestRecords(root).length,1);
 appendRecord({...created,type:'observation',sourceThreadId:'different-source',lifecycle:'completed'},root);assert.equal(pendingTestRecords(root).length,1);
 appendRecord({...created,type:'observation',lifecycle:'completed'},root);assert.equal(pendingTestRecords(root).length,0);assert.match(fs.readFileSync(recordPaths(root).markdown,'utf8'),/答案仍需独立校验/u);
 appendRecord({...created,threadId:'legacy'},root);appendRecord({...created,threadId:'legacy',type:'test',result:{passed:true}},root);assert.equal(pendingTestRecords(root)[0].threadId,'legacy');
 appendRecord({...created,threadId:'legacy',type:'test',result:{lifecycle:'completed'}},root);assert.equal(pendingTestRecords(root).length,0);
 appendRecord({...created,threadId:'deleted'},root);appendRecord({...created,threadId:'deleted',type:'cleanup',deleted:true},root);assert.equal(pendingTestRecords(root).length,0);
 fs.appendFileSync(recordPaths(root).journal,'{partial');assert.throws(()=>pendingTestRecords(root),/test_journal_incomplete/u);
});
