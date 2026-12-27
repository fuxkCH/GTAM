// Pure policy decisions. Callers supply config and bounded matcher outcomes.
const types=['auth','context','network','service'];
const MAX_WAIT_SECONDS=3600;
// 服务故障的单次重试等待最多 15 分钟。
const SERVICE_MAX_WAIT_SECONDS=15*60;
const legacyContext={matchMode:'matchMode',caseSensitive:'caseSensitive',triggerPatterns:'triggerPatterns',compactObservationSeconds:'compactObservationSeconds'};
const executionFields=['composerRetryAttempts','composerRetryIntervalSeconds','uiTimeoutSeconds'];
function effectivePolicies(raw,defaults){
 const policies={},origins={},warnings=[];
 for(const type of types){
  const explicit=raw.exceptionPolicies?.[type]??{},base=defaults.exceptionPolicies[type],policy={};
  const value=(name,fallback,legacy)=>{
   const supplied=Object.hasOwn(explicit,name),old=legacy&&Object.hasOwn(raw,legacy),field=type+'.'+name;
   origins[field]=supplied?'explicit':old?'legacy':'default';if(supplied&&old)warnings.push({field,shadowed:legacy});
   return structuredClone(supplied?explicit[name]:old?raw[legacy]:fallback);
  };
  for(const name of ['enabled','matchMode','caseSensitive','triggerPatterns'])policy[name]=value(name,base[name]??defaults[legacyContext[name]],type==='context'?legacyContext[name]:null);
  policy.action=value('action',base.action);
  // Explicit credential, permission and quota failures require user action.
  // Keep reading older saved choices while applying the current notify policy.
  if(type==='auth'&&policy.action==='iq_resume')policy.action='notify';
  if(type==='context'){
   if(!Object.hasOwn(explicit,'action')&&Object.hasOwn(raw,'resumeGoalAfterCompact')){policy.action=raw.resumeGoalAfterCompact?'compact_iq':'compact_only';origins['context.action']='legacy';}
   else if(Object.hasOwn(explicit,'action')&&Object.hasOwn(raw,'resumeGoalAfterCompact'))warnings.push({field:'context.action',shadowed:'resumeGoalAfterCompact'});
   policy.compactObservationSeconds=value('compactObservationSeconds',base.compactObservationSeconds??defaults.compactObservationSeconds,'compactObservationSeconds');
  }
  policy.execution={};
  for(const name of executionFields){
   const supplied=Object.hasOwn(explicit.execution??{},name),old=type==='context'&&Object.hasOwn(raw,name),field=type+'.execution.'+name;
   policy.execution[name]=supplied?explicit.execution[name]:old?raw[name]:base.execution?.[name]??defaults[name];origins[field]=supplied?'explicit':old?'legacy':'default';
   if(supplied&&old)warnings.push({field,shadowed:name});
  }
  if(base.retry)policy.retry={...base.retry,...explicit.retry};
  policies[type]=policy;
 }
 return {policies,origins,warnings};
}
const codes={
 auth:new Set(['invalid_api_key','authentication_error','insufficient_quota','quota_exceeded','permission_denied']),
 context:new Set(['session_turn_limit_exceeded','context_length_exceeded','context_window_exceeded']),
 network:new Set(['econnreset','econnrefused','etimedout','enetunreach','eai_again','enotfound']),
 service:new Set(['server_error','service_unavailable','overloaded_error','rate_limit_exceeded'])
};
// Bare 401/403 can originate in a transient gateway refusal. Explicit credential,
// permission and quota error codes above retain precedence over HTTP status.
const networkStatuses=new Set([401,403,408]);
const serviceStatuses=new Set([429,...Array.from({length:100},(_,index)=>500+index)]);
function errorCodeCatalog(){
 return {
  context:[...codes.context],
  network:[...networkStatuses,...Array.from(codes.network,code=>code.toUpperCase())],
  auth:[...codes.auth],
  service:[...serviceStatuses,...codes.service]
 };
}
function selectPolicy(input,policies){
 const chosen=(type,matchedBy)=>({status:policies[type].enabled?'selected':'disabled',type,action:policies[type].action,matchedBy});
 const code=String(input.errorCode??'').toLowerCase();
 for(const type of types)if(codes[type].has(code))return chosen(type,'code');
 if(networkStatuses.has(input.httpStatus))return chosen('network','http_status');
 if(serviceStatuses.has(input.httpStatus))return chosen('service','http_status');
 for(const type of types){
  const outcome=input.matchResults?.[type];
  if(outcome==='invalid'||outcome==='timeout')return {status:'indeterminate',type,reason:'regex_'+outcome};
  if(outcome==='match')return chosen(type,'text');
 }
 return {status:'no_match'};
}
function retryDelaySeconds(policy,attemptIndex){
 if(!Number.isSafeInteger(attemptIndex)||attemptIndex<0)throw new Error('invalid_attempt_index');
 const retry=policy.retry,service=Object.hasOwn(retry,'intervalSeconds');
 const maximum=service?SERVICE_MAX_WAIT_SECONDS:Math.min(MAX_WAIT_SECONDS,retry.maxSeconds);
 let delay=Math.min(maximum,service?retry.intervalSeconds:retry.initialSeconds);
 // Compare before doubling; even a very large attempt index terminates at cap.
 for(let n=0;n<attemptIndex&&delay<maximum;n++)delay=delay>=maximum/2?maximum:delay*2;
 return delay;
}
function secondsToMilliseconds(seconds){
 if(typeof seconds!=='number'||!Number.isFinite(seconds)||seconds<=0)throw new Error('invalid_duration');return Math.ceil(Math.min(seconds,MAX_WAIT_SECONDS)*1000);
}
function deadlineAfter(now,seconds){
 const deadline=now+secondsToMilliseconds(seconds);if(!Number.isSafeInteger(now)||!Number.isSafeInteger(deadline)||!Number.isFinite(new Date(deadline).getTime()))throw new Error('invalid_deadline');return deadline;
}
module.exports={effectivePolicies,errorCodeCatalog,selectPolicy,retryDelaySeconds,secondsToMilliseconds,deadlineAfter,MAX_WAIT_SECONDS,SERVICE_MAX_WAIT_SECONDS};
