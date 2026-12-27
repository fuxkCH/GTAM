const test=require("node:test"),assert=require("node:assert/strict"),fs=require("node:fs"),os=require("node:os"),path=require("node:path"),{spawn}=require("node:child_process");
const {recordProjectFailure,readProjectFailures,resolveProjectRoot,recordName}=require("../lib/project-failure-record.cjs");
function fixture(t){
 const parent=fs.realpathSync(os.tmpdir()),root=fs.mkdtempSync(path.join(parent,"compact-project-record-")),project=path.join(root,"project"),cwd=path.join(project,"src","nested");
 fs.mkdirSync(cwd,{recursive:true});fs.mkdirSync(path.join(project,".git"));t.after(()=>{assert.equal(path.dirname(fs.realpathSync(root)),parent);assert.equal(fs.lstatSync(root).isSymbolicLink(),false);fs.rmSync(root,{recursive:true,force:true});});
 const thread={id:"source",cwd,hostId:"local"};
 const state={id:"source",sourceTitle:"业务聊天",sourceCwd:cwd,interruptionId:"interruption",goalBefore:{goalId:"original-goal"},status:"goal_test_failed",goalTestAttempt:1,goalTestExpectedAnswer:"21",goalTest:{passed:false,reason:"test_answer_incorrect",answer:"29颗",threadId:"test-1",model:"same-model",reasoningEffort:"max"},scanIntervalSeconds:300,updatedAt:"2026-12-07T02:04:06Z"};
 return {root,project,cwd,thread,state,file:path.join(project,recordName)};
}
test("a nested source directory records readable failure details at its own Git root",t=>{
 const f=fixture(t),result=recordProjectFailure(f.state,f.thread),text=fs.readFileSync(f.file,"utf8");
 assert.equal(result.file,f.file);assert.equal(result.appended,true);assert.equal(fs.existsSync(path.join(f.cwd,recordName)),false);
 for(const expected of ["2026-12-07 10:04:06","业务聊天","source","original-goal","答案与预期不符","29颗","21","same-model","下轮扫描"])assert.ok(text.includes(expected),expected);
});
test('a changed recovery source has a readable durable reason without reporting an IQ failure',t=>{
 const f=fixture(t);recordProjectFailure({...f.state,status:'deferred',reason:'pending_source_turn_changed',goalTest:null,currentTurnId:'new-turn',currentTurnStatus:'interrupted'},f.thread);
 const value=fs.readFileSync(f.file,'utf8');assert.match(value,/旧失败轮次之后出现新轮次/u);assert.match(value,/下次扫描重新核对/u);assert.doesNotMatch(value,/答案与预期不符/u);
});
test('failure records keep the newest event before older history',t=>{
 const f=fixture(t);
 recordProjectFailure({...f.state,updatedAt:'2026-12-07T02:04:06Z'},f.thread);
 recordProjectFailure({...f.state,updatedAt:'2026-12-07T02:09:06Z',goalTestAttempt:2,goalTest:{...f.state.goalTest,threadId:'test-2'}},f.thread);
 const headings=fs.readFileSync(f.file,'utf8').split(/\r?\n/u).filter(line=>line.startsWith('## '));
 assert.deepEqual(headings.slice(0,2),['## 2026-12-07 10:09:06（北京时间）','## 2026-12-07 10:04:06（北京时间）']);
});
test('concurrent writers keep both owned failure records and their newest-first order',async t=>{
 const f=fixture(t),modulePath=path.resolve(__dirname,'../lib/project-failure-record.cjs'),script='const {recordProjectFailure}=require('+JSON.stringify(modulePath)+');const value=JSON.parse(process.argv[1]);recordProjectFailure(value.state,value.thread);';
 const values=[{...f.state,updatedAt:'2026-12-07T02:04:06Z',goalTestAttempt:1},{...f.state,updatedAt:'2026-12-07T02:09:06Z',goalTestAttempt:2,goalTest:{...f.state.goalTest,threadId:'test-2'}}];
 await Promise.all(values.map(value=>new Promise((resolve,reject)=>{const child=spawn(process.execPath,['-e',script,JSON.stringify({state:value,thread:f.thread})],{windowsHide:true,stdio:'ignore'});child.once('error',reject);child.once('exit',code=>code===0?resolve():reject(new Error('child_exit_'+code)));})));
 const headings=fs.readFileSync(f.file,'utf8').split(/\r?\n/u).filter(line=>line.startsWith('## '));assert.deepEqual(headings.slice(0,2),['## 2026-12-07 10:09:06（北京时间）','## 2026-12-07 10:04:06（北京时间）']);
});
test('readProjectFailures returns only owned complete records in newest-first order',t=>{
 const f=fixture(t);recordProjectFailure({...f.state,updatedAt:'2026-12-07T02:04:06Z'},f.thread);recordProjectFailure({...f.state,updatedAt:'2026-12-07T02:09:06Z',goalTestAttempt:2,goalTest:{...f.state.goalTest,threadId:'test-2'}},f.thread);const result=readProjectFailures(f.cwd);assert.equal(result.root,f.project);assert.equal(result.file,f.file);assert.deepEqual(result.entries.map(entry=>entry.timestampText),['2026-12-07 10:09:06（北京时间）','2026-12-07 10:04:06（北京时间）']);assert.equal(result.entries[0].fields['会话 ID'],'source');assert.equal(result.entries[0].fields['临时测试聊天 ID'],'test-2');
});
test('readProjectFailures rejects an unowned or linked record',t=>{
 const f=fixture(t);fs.writeFileSync(f.file,'用户文档\n');assert.throws(()=>readProjectFailures(f.cwd),/project_record_not_owned/u);fs.unlinkSync(f.file);fs.writeFileSync(f.file,'owned');const linked=path.join(f.root,'linked.md');fs.linkSync(f.file,linked);assert.throws(()=>readProjectFailures(f.cwd),/project_record_not_regular/u);
});
test('notify-only failure is recorded once per effective policy and explains manual follow-up',t=>{
 const f=fixture(t),state={...f.state,status:'notified',exceptionType:'auth',exceptionPolicyFingerprint:'first',reason:'exception_policy_notify',goalTest:null};assert.equal(recordProjectFailure(state,f.thread)?.appended,true);let text=fs.readFileSync(f.file,'utf8');assert.match(text,/策略仅通知/u);assert.match(text,/人工/u);assert.doesNotMatch(text,/保留检查，未确认前不重复发送命令/u);assert.equal(recordProjectFailure(state,f.thread).appended,false);assert.equal(recordProjectFailure({...state,exceptionPolicyFingerprint:'second'},f.thread).appended,true);assert.equal((fs.readFileSync(f.file,'utf8').match(/^## /gmu)||[]).length,2);
});
test('Goal inspection failures are recorded with the test result and remain newest-first',t=>{
 const f=fixture(t),state={...f.state,status:'paused_owned',reason:'test_answer_incorrect',test:{passed:false,answer:'29',reason:'test_answer_incorrect',threadId:'inspection-test',model:'same-model',reasoningEffort:'max'},goalTest:null};
 const result=recordProjectFailure(state,f.thread);assert.equal(result.appended,true);const value=fs.readFileSync(f.file,'utf8');assert.match(value,/智商巡检答错/u);assert.match(value,/inspection-test/u);assert.ok(value.includes('29 / 21'));
});
test('inspection progress, invalid tests, manual pauses and success do not create failure records',t=>{
 const f=fixture(t);
 for(const status of ['inspection_invalid','manual_review','inspection_passed','recovered']){
  assert.equal(recordProjectFailure({...f.state,status,goalBefore:{goalId:'goal-1'}},f.thread),null,status);
 }
 assert.equal(fs.existsSync(f.file),false);
});
test("the nearest worktree .git file wins, while a non-Git project uses the source cwd",t=>{
 const f=fixture(t),worktree=path.join(f.project,"worktree"),nested=path.join(worktree,"src"),plain=path.join(f.root,"plain");
 fs.mkdirSync(nested,{recursive:true});fs.writeFileSync(path.join(worktree,".git"),"gitdir: /unrelated/origin/.git/worktrees/test");fs.mkdirSync(plain);
 assert.equal(resolveProjectRoot(nested),worktree);assert.equal(resolveProjectRoot(plain),plain);
});
test("repeated Hook, cached scan and restarted writer deduplicate the same failure",t=>{
 const f=fixture(t);recordProjectFailure(f.state,f.thread);
 const repeated=recordProjectFailure({...f.state,cached:true,reason:"test_answer_incorrect",updatedAt:"2026-12-07T02:09:06Z"},f.thread);
 assert.equal(repeated.appended,false);assert.equal((fs.readFileSync(f.file,"utf8").match(/^## /gmu)||[]).length,1);
 recordProjectFailure({...f.state,goalTestAttempt:2,goalTest:{...f.state.goalTest,threadId:"test-2"}},f.thread);
 assert.equal((fs.readFileSync(f.file,"utf8").match(/^## /gmu)||[]).length,2);
 const preserved=fs.readFileSync(f.file);assert.equal(recordProjectFailure({...f.state,status:"recovered"},f.thread),null);assert.deepEqual(fs.readFileSync(f.file),preserved);
});
test("a changed defer reason adds a record but ordinary progress and success do not",t=>{
 const f=fixture(t);
 for(const status of ["goal_test_running","goal_test_passed","recovered","compacted","preparing_command"])assert.equal(recordProjectFailure({...f.state,status},f.thread),null);
 assert.equal(fs.existsSync(f.file),false);
 for(const reason of ["draft_present","composer_not_unique"])recordProjectFailure({...f.state,status:"deferred",reason},f.thread);
 assert.equal((fs.readFileSync(f.file,"utf8").match(/^## /gmu)||[]).length,2);
});
test("a wrong source, remote host, changed cwd or missing project never writes elsewhere",t=>{
 const f=fixture(t),other=path.join(f.root,"other");fs.mkdirSync(other);
 for(const thread of [{...f.thread,id:"other-chat"},{...f.thread,hostId:"remote"},{...f.thread,cwd:other},{...f.thread,cwd:"relative/project"},{...f.thread,cwd:path.join(f.root,"missing")}])assert.throws(()=>recordProjectFailure(f.state,thread));
 assert.equal(fs.existsSync(f.file),false);assert.equal(fs.existsSync(path.join(other,recordName)),false);
 assert.throws(()=>resolveProjectRoot(path.parse(f.cwd).root));assert.throws(()=>resolveProjectRoot(os.homedir()));
});
test("a failure without an original Goal is not written to a project",t=>{
 const f=fixture(t);assert.equal(recordProjectFailure({...f.state,goalBefore:null},f.thread),null);assert.equal(fs.existsSync(f.file),false);
});
test("moving within the same project is allowed and pre-test failure retains the source model",t=>{
 const f=fixture(t);recordProjectFailure({...f.state,status:"deferred",reason:"draft_present",goalTest:null,sourceModel:"original-model",sourceEffort:"max"},{...f.thread,cwd:f.project});
 const value=fs.readFileSync(f.file,"utf8");assert.match(value,/original-model \/ max/u);assert.match(value,/存在用户草稿/u);
});
test("a changed Goal does not inherit a stale wrong-answer reason",t=>{
 const f=fixture(t);recordProjectFailure({...f.state,status:"goal_changed",reason:"test_answer_incorrect"},f.thread);assert.match(fs.readFileSync(f.file,"utf8"),/原 Goal 的身份、目标、预算或进度已变化/u);
});
test("an existing user document or hard-linked record is preserved byte for byte",t=>{
 const f=fixture(t);fs.writeFileSync(f.file,"用户自己的文档\n");assert.throws(()=>recordProjectFailure(f.state,f.thread),/not_owned/u);assert.equal(fs.readFileSync(f.file,"utf8"),"用户自己的文档\n");
 fs.unlinkSync(f.file);recordProjectFailure(f.state,f.thread);const before=fs.readFileSync(f.file),linked=path.join(f.root,"linked.md");fs.linkSync(f.file,linked);
 assert.throws(()=>recordProjectFailure({...f.state,goalTestAttempt:2},f.thread),/not_regular/u);assert.deepEqual(fs.readFileSync(linked),before);
});
test("the owned document remains appendable after a Windows editor adds BOM and CRLF",t=>{
 const f=fixture(t);recordProjectFailure(f.state,f.thread);const old="\uFEFF"+fs.readFileSync(f.file,"utf8").replace(/\n/gu,"\r\n");fs.writeFileSync(f.file,old,"utf8");
 recordProjectFailure({...f.state,goalTestAttempt:2,goalTest:{...f.state.goalTest,threadId:"test-2"}},f.thread);assert.ok(fs.readFileSync(f.file,"utf8").startsWith(old));
});
test("a symbolic record path is rejected instead of appending to its target",t=>{
 const f=fixture(t),other=path.join(f.root,"other.md");fs.writeFileSync(other,"preserve");
 fs.symlinkSync(other,f.file,"file");assert.throws(()=>recordProjectFailure(f.state,f.thread),/not_regular/u);assert.equal(fs.readFileSync(other,"utf8"),"preserve");
});
test("record values cannot inject headings or raw HTML",t=>{
 const f=fixture(t);recordProjectFailure({...f.state,sourceTitle:"<script>bad</script>\n## injected",reason:"<img src=x>\n- fake"},f.thread);
 const text=fs.readFileSync(f.file,"utf8");assert.doesNotMatch(text,/<script|<img|^## injected/gmu);assert.match(text,/&lt;script&gt;/u);
});
test("backfilled cached results do not promise a retry that the old installed version cannot perform",t=>{
 const f=fixture(t);recordProjectFailure({...f.state,cached:true},f.thread);const value=fs.readFileSync(f.file,"utf8");assert.match(value,/以已安装版本/u);assert.doesNotMatch(value,/下轮扫描重新独立答题/u);
});
test("an incomplete append without a completion marker does not suppress the later complete record",t=>{
 const f=fixture(t);recordProjectFailure(f.state,f.thread);const value=fs.readFileSync(f.file,'utf8'),end=value.indexOf('<!-- compact-on-trigger-event:');assert.ok(end>0);fs.writeFileSync(f.file,value.slice(0,end-20));
 assert.equal(recordProjectFailure(f.state,f.thread).appended,true);assert.equal(recordProjectFailure(f.state,f.thread).appended,false);assert.match(fs.readFileSync(f.file,'utf8'),/<!-- compact-on-trigger-event:[a-f0-9]{64} -->\n\n$/u);
});
test("Recovery passes the exact source directory to the project record writer",async t=>{
 const f=fixture(t),{Recovery}=require("../lib/recovery.cjs"),{defaults}=require('./fixtures/recovery-config.cjs'),failure={id:"interruption",status:"failed",error:{message:defaults.triggerPatterns[0]},items:[]};
 const snapshot={thread:{...f.thread,title:"业务聊天",status:{type:"idle"}},turns:[{id:"compact",status:"completed",items:[{type:"contextCompaction"}]},failure]};
 const engine=new Recovery({...defaults,enabled:true},path.join(f.root,"runtime"),{read:async()=>structuredClone(snapshot),goal:()=>({goal_id:"original-goal",objective:"preserve",token_budget:null,tokens_used:1,status:"blocked"}),goalTest:async()=>({...f.state.goalTest}),log:()=>{},report:(state,thread)=>recordProjectFailure(state,thread)});
 assert.equal((await engine.scanOne("source")).status,"goal_test_failed");assert.ok(fs.existsSync(f.file));assert.equal((fs.readFileSync(f.file,"utf8").match(/^## /gmu)||[]).length,1);
});
test('connectivity failures are durably recorded for each attempt with the next recovery operation',t=>{
 const f=fixture(t),state={...f.state,flow:'connectivity',exceptionType:'network',status:'waiting_retry',reason:'connectivity_failed',goalTest:null,roundIndex:0,policyAttemptIndex:1,nextAttemptAt:'2026-12-07T02:05:06Z'};
 assert.equal(recordProjectFailure({...state,reason:'exception_retry_wait'},f.thread),null);
 assert.equal(recordProjectFailure(state,f.thread)?.appended,true);
 assert.equal(recordProjectFailure(state,f.thread)?.appended,false);
 assert.equal(recordProjectFailure({...state,policyAttemptIndex:2},f.thread)?.appended,true);
 const text=fs.readFileSync(f.file,'utf8');assert.equal((text.match(/^## /gmu)||[]).length,2);assert.match(text,/先恢复 Goal/u);assert.match(text,/10:05:06/u);
});
