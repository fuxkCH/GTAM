const test=require("node:test"),assert=require("node:assert/strict"),fs=require("node:fs"),os=require("node:os"),path=require("node:path");
const {publishStatus,statusPaths,describe}=require("../lib/recovery-status.cjs");
function fixture(t){const root=fs.mkdtempSync(path.join(os.tmpdir(),"compact-result-"));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));const notifications=[];return {root,notifications,notify:event=>notifications.push(event)};}
test('a changed queued source explains the recovery hold and next scan without claiming a test failure',t=>{
 const f=fixture(t);publishStatus({id:'source',sourceTitle:'Source',status:'deferred',reason:'pending_source_turn_changed',currentTurnId:'new-turn',currentTurnStatus:'interrupted',updatedAt:'2026-12-09T05:00:00Z'},f.root,{notify:f.notify});
 const html=fs.readFileSync(statusPaths(f.root).html,'utf8');assert.match(html,/旧失败轮次之后出现新轮次/u);assert.match(html,/下次扫描重新核对/u);assert.match(html,/new-turn/u);assert.match(html,/interrupted/u);assert.equal(f.notifications.length,0);
});
test('an unavailable desktop route explains that no command was sent and notifies only once per reason',t=>{
 const f=fixture(t),state={id:'source',sourceTitle:'Source',interruptionId:'failed-turn',status:'deferred',reason:'interactive_desktop_unavailable',scanIntervalSeconds:300,updatedAt:'2026-12-10T05:00:00Z'};
 publishStatus(state,f.root,{notify:f.notify});assert.equal(f.notifications.length,1);assert.match(f.notifications[0].message,/交互桌面暂不可用/u);assert.match(f.notifications[0].message,/恢复命令未发送/u);assert.match(f.notifications[0].message,/下次扫描重试/u);
 publishStatus({...state,updatedAt:'2026-12-10T05:05:00Z'},f.root,{notify:f.notify});assert.equal(f.notifications.length,1);
assert.match(fs.readFileSync(statusPaths(f.root).html,'utf8'),/恢复命令未发送；插件会在下次扫描重试/u);
 publishStatus({...state,reason:'codex_renderer_unavailable'},f.root,{notify:f.notify});assert.equal(f.notifications.length,2);assert.match(f.notifications[1].message,/界面渲染器暂不可用/u);
});
test('notify-only policy is visible without claiming an IQ result or automatic retry',t=>{
 const f=fixture(t),state={id:'source',sourceTitle:'Auth exception',interruptionId:'failure',status:'notified',exceptionType:'auth',exceptionPolicyFingerprint:'policy-1',reason:'exception_policy_notify',updatedAt:'2026-12-07T02:04:06Z'};publishStatus(state,f.root,{notify:f.notify});assert.equal(f.notifications.length,1);assert.match(f.notifications[0].message,/鉴权/u);assert.match(f.notifications[0].message,/仅通知/u);assert.doesNotMatch(f.notifications[0].message,/答题通过|下轮扫描/u);publishStatus(state,f.root,{notify:f.notify});assert.equal(f.notifications.length,1);publishStatus({...state,exceptionPolicyFingerprint:'policy-2'},f.root,{notify:f.notify});assert.equal(f.notifications.length,2);assert.match(fs.readFileSync(statusPaths(f.root).html,'utf8'),/仅通知/u);
});
const failed={id:"business",sourceTitle:"业务 <聊天> & 标题",interruptionId:"failed-turn",status:"goal_test_failed",goalTestAttempt:1,goalTestExpectedAnswer:"21",goalTest:{passed:false,reason:"test_answer_incorrect",answer:"29颗",threadId:"test-1",model:"same-model",reasoningEffort:"max"},scanIntervalSeconds:300,updatedAt:"2026-12-07T02:04:06Z"};
test('business failure describes its actual deadline and exhausted round instead of a fictitious five-minute scan',t=>{
 const f=fixture(t),state={...failed,exceptionType:'network',policyAttemptIndex:1,nextAttemptAt:'2026-12-07T02:05:06Z'};publishStatus(state,f.root,{notify:f.notify});assert.match(f.notifications[0].message,/10:05:06/u);assert.doesNotMatch(f.notifications[0].message,/5 分钟/u);publishStatus({...state,goalTestAttempt:5,roundExhausted:true,nextAttemptAt:null},f.root,{notify:f.notify});assert.match(f.notifications[1].message,/本轮.*次数.*用尽/u);
});
test("the visible report and notification contain the answer, expected answer, chat and retry policy",t=>{
 const f=fixture(t);publishStatus(failed,f.root,{notify:f.notify});const html=fs.readFileSync(statusPaths(f.root).html,"utf8");
 for(const expected of ["29颗","21","未通过","下轮扫描","5 分钟","业务 &lt;聊天&gt; &amp; 标题","same-model"])assert.ok(html.includes(expected),expected);
 assert.equal(f.notifications.length,1);assert.match(f.notifications[0].message,/29颗/u);assert.match(f.notifications[0].message,/21/u);assert.match(f.notifications[0].message,/下轮扫描/u);
});
test("duplicate Hook and scan summaries do not repeat a notification for the same test",t=>{
 const f=fixture(t);for(const status of [failed.status,"compacted",failed.status])publishStatus({...failed,status},f.root,{notify:f.notify});assert.equal(f.notifications.length,1);
 publishStatus({...failed,goalTestAttempt:2,goalTest:{...failed.goalTest,threadId:"test-2"}},f.root,{notify:f.notify});assert.equal(f.notifications.length,2);
});
test("a passing answer and a confirmed Goal recovery are shown as separate facts",t=>{
 const f=fixture(t);const passed={...failed,status:"goal_test_passed",goalTestAttempt:2,goalTest:{...failed.goalTest,passed:true,reason:undefined,answer:"21",threadId:"test-2"}};
 publishStatus(passed,f.root,{notify:f.notify});assert.match(f.notifications[0].message,/通过/u);assert.match(f.notifications[0].message,/核对/u);
 publishStatus({...passed,status:"recovered",goalStatus:"active"},f.root,{notify:f.notify});const html=fs.readFileSync(statusPaths(f.root).html,"utf8");assert.match(html,/Goal 已恢复/u);assert.match(f.notifications[1].message,/Goal 已恢复/u);
});
test("an ownership failure reports a protected stop rather than promising another test",t=>{
 const f=fixture(t);publishStatus({...failed,goalTest:{...failed.goalTest,reason:"test_chat_not_owned"}},f.root,{notify:f.notify});
 assert.doesNotMatch(f.notifications[0].message,/下轮扫描/u);assert.match(f.notifications[0].message,/人工检查/u);
});
test("notification errors preserve the readable result and are reported",t=>{
 const f=fixture(t);let error;publishStatus(failed,f.root,{notify:()=>{throw new Error("shell unavailable");},onError:value=>error=value});assert.match(error.message,/shell unavailable/u);assert.ok(fs.existsSync(statusPaths(f.root).html));
});
test("a wrong answer with unconfirmed safe cleanup never promises an automatic new test",t=>{
 const f=fixture(t);publishStatus({...failed,goalTest:{...failed.goalTest,cleanupError:"test_used_tools"}},f.root,{notify:f.notify});assert.doesNotMatch(f.notifications[0].message,/下轮扫描/u);assert.match(f.notifications[0].message,/人工检查/u);
});
test("report content cannot inject markup or executable scripts",t=>{
 const f=fixture(t);publishStatus({...failed,sourceTitle:'<script>alert("title")</script>',goalTest:{...failed.goalTest,answer:'<img src=x onerror=alert(1)>'}},f.root,{notify:f.notify});
 const html=fs.readFileSync(statusPaths(f.root).html,"utf8");assert.doesNotMatch(html,/<script|<img/iu);assert.match(html,/&lt;img/u);
});
test("the status page retains the project history path after Goal recovery",t=>{
 const f=fixture(t),file=path.join(f.root,'Goal恢复失败记录.md');publishStatus({...failed,projectFailureRecord:file},f.root,{notify:f.notify});
 publishStatus({...failed,status:'recovered',goalStatus:'active'},f.root,{notify:f.notify});assert.ok(fs.readFileSync(statusPaths(f.root).html,'utf8').includes(file));
});
test('connectivity progress describes the next real operation and notifies once per attempt',t=>{
 const f=fixture(t),state={id:'source',sourceTitle:'Source',interruptionId:'failed-turn',flow:'connectivity',exceptionType:'service',status:'connectivity_pending',reason:'connectivity_waiting',awaitingConnectivity:true,roundIndex:0,policyAttemptIndex:1,nextAttemptAt:'2026-12-07T02:05:06Z',updatedAt:'2026-12-07T02:04:06Z'};
 publishStatus(state,f.root,{notify:f.notify});
 assert.equal(f.notifications.length,1);assert.match(f.notifications[0].message,/模型连通/u);
 assert.match(describe(state).retry,/检查模型连通证据/u);
 publishStatus({...state,nextAttemptAt:'2026-12-07T02:06:06Z'},f.root,{notify:f.notify});assert.equal(f.notifications.length,1);
 publishStatus({...state,policyAttemptIndex:2},f.root,{notify:f.notify});assert.equal(f.notifications.length,2);
 assert.match(describe({...state,status:'waiting_retry',reason:'connectivity_failed',awaitingConnectivity:false}).retry,/先恢复 Goal/u);
 assert.match(describe({...state,status:'deferred',pendingFailure:{status:'goal_test_failed',reason:'test_no_reply'}}).retry,/暂停/u);
});
test('connectivity failures notify with the retry time and keep an unconfirmed pause visible',t=>{
 const f=fixture(t),state={...failed,flow:'connectivity',exceptionType:'network',status:'waiting_retry',reason:'connectivity_timeout',goalTest:null,roundIndex:0,policyAttemptIndex:1,nextAttemptAt:'2026-12-07T02:05:06Z'};
 publishStatus(state,f.root,{notify:f.notify});assert.equal(f.notifications.length,1);assert.match(f.notifications[0].message,/连通超时/u);assert.match(f.notifications[0].message,/10:05:06/u);
 publishStatus({...state,status:'deferred',reason:'goal_pause_unconfirmed',pendingFailure:{status:'goal_test_failed',reason:'test_no_reply'}},f.root,{notify:f.notify});
 assert.equal(f.notifications.length,2);assert.match(f.notifications[1].message,/暂停.*确认/u);assert.doesNotMatch(f.notifications[1].message,/Goal 已暂停/u);
});
