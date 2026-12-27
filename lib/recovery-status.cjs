const fs=require("node:fs"),path=require("node:path"),{spawn}=require("node:child_process");
const {readJson,writeJson,canRetryTest}=require("./recovery.cjs");
const defaults=require('../config.defaults.json');
function statusPaths(root){return {json:path.join(root,"recovery-status.json"),html:path.join(root,"恢复状态.html")};}
const escape=value=>String(value??"—").replace(/[&<>"']/gu,char=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"})[char]);
function isDesktopUnavailable(state){
 return state.status==='deferred'&&['interactive_desktop_unavailable','codex_renderer_unavailable'].includes(state.reason);
}
const {messages,resolveLanguage}=require('./i18n.cjs');
function describe(state,language='zh-CN'){
 const words=messages(language),result=state.goalTest||state.test;
 const exceptionLabel=state.exceptionType&&words[state.exceptionType];
 const reason=state.reason||result?.reason;
 const due=state.nextAttemptAt&&new Date(state.nextAttemptAt);
 function retryText(){
  if(reason==='pending_source_turn_changed')return words.retryChanged;
  if(state.status==='notified')return words.notifyOnly;
  if(state.exceptionType){
   if(state.roundExhausted&&!due)return words.exhausted;
   if(!due||!Number.isFinite(due.getTime()))return words.waiting;
   const time=new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Shanghai',year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit',hour12:false}).format(due);
   let key='retryAt';
   if(state.flow==='connectivity'){
    if(state.pendingFailure)key='retryPauseAt';
    else if(state.awaitingConnectivity)key='retryConnectivityCheckAt';
    else if(!state.connectivityEvidence)key='retryConnectivityAt';
   }
   return words[key].replace('{time}',time);
  }
  if(isDesktopUnavailable(state))return words.retryDesktop;
  if(!canRetryTest(result))return words.review;
  const minutes=state.scanIntervalSeconds/60;
  const interval=Number.isInteger(minutes)?minutes+' '+words.minutes:state.scanIntervalSeconds+' '+words.seconds;
  return words.retryScan.replace('{interval}',interval);
 }
 let label=words['status.'+state.status]||state.status;
 if(state.status==='recovered'){
  if(state.goalStatus==='complete')label=words['status.complete'];
  else if(state.goalStatus!=='active')label=words['status.compact_done'];
 }else if(['compact_retry_exhausted','compact_retry_state_unknown','native_goal_control_unavailable','conditional_goal_control_unverified'].includes(reason))label=words['reason.'+reason];
 const showRetry=reason==='pending_source_turn_changed'||['notified','goal_test_failed'].includes(state.status)||state.exceptionType&&['waiting_retry','deferred','goal_test_pending','connectivity_pending','evidence_pending','pause_unconfirmed'].includes(state.status);
 const retry=showRetry?retryText():'—';
 const parts=[label];
 if(state.status==='notified'){
  if(exceptionLabel)parts.unshift(exceptionLabel);
  parts.push(words.notifyOnly);
 }else if(isDesktopUnavailable(state))parts.push(words['reason.'+reason],words.retryDesktop);
 else if(['goal_test_failed','goal_test_passed','recovered'].includes(state.status)){
  parts.push(words.actual+words.separator+(result?.answer??words.noAnswer),words.expected+words.separator+(state.goalTestExpectedAnswer??words.missing));
  if(state.status==='goal_test_failed')parts.push(retry);
 }else if(state.flow==='connectivity'){
  if(reason)parts.push(words['reason.'+reason]||reason);
  if(showRetry)parts.push(retry);
 }else if(result?.passed)parts.push(words.passed);
 return {label,message:parts.join(' · '),exceptionLabel,reason:words['reason.'+reason]||reason,retry};
}
function renderStatus(entries,language='zh-CN'){
 const words=messages(language);
 const cards=entries.map(state=>{
  const view=describe(state,language),result=state.goalTest;
  const time=new Date(state.updatedAt).toLocaleString(resolveLanguage(language),{timeZone:"Asia/Shanghai",hour12:false});
  return '<article><h2>'+escape(state.sourceTitle||state.id)+'</h2><p class="state">'+escape(view.label)+'</p>'+(isDesktopUnavailable(state)?'<p>'+escape(view.message)+'</p>':'')+'<dl>'+[
   [words.actual,result?.answer],[words.expected,state.goalTestExpectedAnswer],[words.attempt,state.goalTestAttempt],[words.model,[result?.model||state.sourceModel,result?.reasoningEffort||state.sourceEffort].filter(Boolean).join(" / ")||null],[words.compactCount,state.compactAttemptCount],[words.limit,state.compactRetryExhausted?words.used:words.maxThree],[words.representative,state.inspectionGroup?.representativeId],[words.group,state.inspectionGroup?.groupKey],[words.next,view.retry],[words.reason,view.reason],[words.projectLog,state.projectFailureRecord],[words.writeError,state.projectRecordError],[words.updated,time],[words.source,state.id]
  ,...(state.currentTurnId?[[words.turn,state.currentTurnId],[words.turnState,state.currentTurnStatus]]:[])
  ,...(view.exceptionLabel?[[words.type,view.exceptionLabel]]:[])].map(([key,value])=>'<dt>'+escape(key)+'</dt><dd>'+escape(value)+'</dd>').join("")+'</dl></article>';
 }).join("");
 return '<!doctype html><html lang="'+resolveLanguage(language)+'"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>'+escape(words.statusTitle)+'</title><style>body{font:16px/1.6 "Segoe UI","Microsoft YaHei",sans-serif;background:#f4f6f8;color:#18232f;max-width:900px;margin:32px auto;padding:0 20px}article{background:white;border:1px solid #cbd3dc;border-radius:8px;padding:20px;margin:20px 0}h1{font-size:26px}h2{font-size:20px;margin:0}.state{font-weight:600;color:#174573}dl{display:grid;grid-template-columns:190px 1fr;gap:8px;margin-bottom:0}dt{color:#455363}dd{margin:0;overflow-wrap:anywhere}p{overflow-wrap:anywhere}@media(max-width:600px){dl{display:block}dd{margin:0 0 12px}}</style><h1>'+escape(words.statusTitle)+'</h1><p>'+escape(words.statusHelp)+'</p>'+ (cards||'<p>'+escape(words.statusEmpty)+'</p>')+'</html>';
}
function notifyWindows(event,onError=()=>{}){
 if(process.platform!=="win32")return;
 const payload=Buffer.from(JSON.stringify(event),"utf8").toString("base64");
 const script=path.resolve(__dirname,"../windows/notify-result.ps1");
 const child=spawn("powershell.exe",["-NoProfile","-NonInteractive","-STA","-ExecutionPolicy","Bypass","-WindowStyle","Hidden","-File",script,"-Payload",payload,"-DurationSeconds",String(event.durationSeconds??defaults.notificationDurationSeconds)],{windowsHide:true,stdio:"ignore"});
 child.once("error",onError);child.once("exit",code=>{if(code)onError(new Error("notification_exit_"+code));});child.unref();
}
function publishStatus(state,root,{notify=notifyWindows,onError=()=>{},language='zh-CN',notificationDurationSeconds=defaults.notificationDurationSeconds}={}){
 const files=statusPaths(root),saved=readJson(files.json)||{entries:[]};
 const previous=saved.entries.find(row=>row.id===state.id),view=describe(state,language),words=messages(language);
 const connectivityNotice=state.flow==='connectivity'&&(state.status==='connectivity_pending'||state.pendingFailure||state.status==='waiting_retry'&&['connectivity_failed','connectivity_timeout'].includes(state.reason));
 const notifiable=["notified","goal_test_passed","goal_test_failed","recovered","compact_failed","resume_unconfirmed"].includes(state.status)||isDesktopUnavailable(state)||state.status==="deferred"&&state.goalTest?.passed||connectivityNotice;
 const key=notifiable?[state.interruptionId,state.status,state.goalTest?.threadId,state.goalTestAttempt,state.reason||state.goalTest?.reason,...(state.status==='notified'?[state.exceptionPolicyFingerprint]:[]),...(state.flow==='connectivity'?[state.roundIndex,state.policyAttemptIndex]:[])].join("\n"):previous?.notificationKey;
 const entry={...state,projectFailureRecord:state.projectFailureRecord||previous?.projectFailureRecord,notificationKey:key};
 // Keep the status page bounded; the separate test journal retains history.
 const entries=[entry,...saved.entries.filter(row=>row.id!==state.id)].slice(0,100);
 writeJson(files.json,{entries});
 const temp=files.html+"."+process.pid+".tmp";fs.writeFileSync(temp,renderStatus(entries,language),"utf8");fs.renameSync(temp,files.html);
 if(notifiable&&key!==previous?.notificationKey)try{notify({tip:words.statusTitle,title:words.statusTitle+words.separator+(state.sourceTitle||state.id),message:view.message,report:files.html,durationSeconds:notificationDurationSeconds},onError);}catch(error){onError(error);}
 return files;
}
module.exports={publishStatus,statusPaths,renderStatus,notifyWindows,describe};
