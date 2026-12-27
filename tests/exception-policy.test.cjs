const test=require('node:test'),assert=require('node:assert/strict');
const {effectivePolicies,selectPolicy,retryDelaySeconds,secondsToMilliseconds,deadlineAfter}=require('../lib/exception-policy.cjs');
const defaults=require('../config.defaults.json');
test('legacy context fields retain per-field precedence when only another category is saved',()=>{
 const raw={matchMode:'regex',triggerPatterns:['personal.*limit'],caseSensitive:true,resumeGoalAfterCompact:false,uiTimeoutSeconds:9,exceptionPolicies:{network:{enabled:true},context:{caseSensitive:false}}},before=structuredClone(raw);
 const result=effectivePolicies(raw,defaults);
 assert.equal(result.policies.context.matchMode,'regex');assert.deepEqual(result.policies.context.triggerPatterns,raw.triggerPatterns);assert.equal(result.policies.context.caseSensitive,false);assert.equal(result.policies.context.action,'compact_only');assert.equal(result.policies.context.execution.uiTimeoutSeconds,9);assert.equal(result.policies.network.enabled,true);assert.equal(result.policies.auth.enabled,false);assert.equal(result.policies.service.enabled,false);assert.deepEqual(raw,before);
 assert.equal(result.origins['context.matchMode'],'legacy');assert.equal(result.origins['context.caseSensitive'],'explicit');assert.ok(result.warnings.some(w=>w.field==='context.caseSensitive'));
});
test('explicit context action wins without copying or changing legacy values',()=>{
 const raw={resumeGoalAfterCompact:false,triggerPatterns:['old'],exceptionPolicies:{context:{action:'notify',triggerPatterns:['new']}}};
 const result=effectivePolicies(raw,defaults);assert.equal(result.policies.context.action,'notify');assert.deepEqual(result.policies.context.triggerPatterns,['new']);assert.equal(raw.resumeGoalAfterCompact,false);assert.deepEqual(raw.triggerPatterns,['old']);
 const other=effectivePolicies({},defaults);result.policies.context.triggerPatterns.push('mutation');assert.deepEqual(other.policies.context.triggerPatterns,defaults.triggerPatterns);
});
test('distribution policies and execution defaults are complete and new recovery categories default off',()=>{
 const p=effectivePolicies({},defaults).policies;assert.equal(p.context.enabled,true);assert.equal(p.context.action,'compact_iq');
 assert.equal(p.network.enabled,false);assert.equal(p.network.action,'backoff_iq');assert.deepEqual(p.network.retry,{initialSeconds:30,maxSeconds:3600,maxAttempts:50});assert.equal(p.auth.enabled,false);assert.equal(p.auth.action,'notify');assert.equal(p.service.enabled,false);assert.deepEqual(p.service.retry,{intervalSeconds:300,maxAttempts:3});
 for(const policy of Object.values(p)){assert.equal(policy.execution.composerRetryAttempts,5);assert.equal(policy.execution.composerRetryIntervalSeconds,2);assert.equal(policy.execution.uiTimeoutSeconds,15);}
});
test('structured errors outrank text and a disabled stronger category cannot fall through',()=>{
 const p=effectivePolicies({exceptionPolicies:{network:{enabled:true},service:{enabled:true}}},defaults).policies;
 const matches={auth:'no_match',context:'match',network:'match',service:'match'};
 const result=selectPolicy({errorCode:'insufficient_quota',httpStatus:429,matchResults:matches},p);assert.equal(result.type,'auth');assert.equal(result.status,'disabled');assert.equal(result.matchedBy,'code');
 assert.equal(selectPolicy({errorCode:'session_turn_limit_exceeded',httpStatus:500,matchResults:{auth:'match'}},p).type,'context');
 assert.equal(selectPolicy({errorCode:'ECONNRESET',httpStatus:500},p).type,'network');
 assert.equal(selectPolicy({httpStatus:403,matchResults:matches},p).type,'network');
 assert.equal(selectPolicy({httpStatus:503,matchResults:{context:'match'}},p).type,'service');
});
test('the Hook reference covers exactly the built-in HTTP and named request errors',()=>{
 const {errorCodeCatalog}=require('../lib/exception-policy.cjs');
 const {hookStatus}=require('../lib/recovery.cjs');
 const catalog=errorCodeCatalog(),policies=effectivePolicies({},defaults).policies;
 for(const policy of Object.values(policies))policy.enabled=true;
 const config={enabled:true,stopHookEnabled:true,postModelRequestHookEnabled:true,exceptionPolicies:policies};
 const request={hook_event_name:'PostModelRequest',session_id:'test',turn_id:'turn',status:'failed'};
 const all=Object.values(catalog).flat();
 assert.equal(new Set(all).size,122);
 assert.equal(all.filter(value=>typeof value==='string').length,18);
 for(let httpStatus=100;httpStatus<600;httpStatus++){
  const expected=[401,403,408,429].includes(httpStatus)||httpStatus>=500;
  assert.equal(all.includes(httpStatus),expected,String(httpStatus));
  assert.equal(selectPolicy({httpStatus},policies).status,expected?'selected':'no_match');
 }
 for(const [type,values] of Object.entries(catalog)){
  for(const value of values){
   const error=typeof value==='number'?{httpStatus:value}:{errorCode:value.toUpperCase()};
   assert.equal(selectPolicy(error,policies).type,type,String(value));
   assert.equal(hookStatus({...request,error},config),'matched');
   assert.equal(hookStatus({hook_event_name:'Stop',session_id:'test',last_assistant_message:String(value)},config),'no_match');
  }
 }
});
test('text precedence is auth then context then network then service and input stays immutable',()=>{
 const p=effectivePolicies({exceptionPolicies:{auth:{enabled:true,action:'iq_resume'}}},defaults).policies,input={matchResults:{auth:'match',context:'match',network:'match',service:'match'}},before=structuredClone(input);
 assert.deepEqual(selectPolicy(input,p),{status:'selected',type:'auth',action:'notify',matchedBy:'text'});assert.deepEqual(input,before);
 assert.equal(selectPolicy({matchResults:{network:'match'}},p).status,'disabled');assert.equal(selectPolicy({matchResults:{context:'no_match'}},p).status,'no_match');
});
test('an invalid or timed out stronger text matcher cannot authorize a weaker recovery',()=>{
 const p=effectivePolicies({},defaults).policies;for(const outcome of ['invalid','timeout']){const result=selectPolicy({matchResults:{auth:outcome,context:'match'}},p);assert.equal(result.status,'indeterminate');assert.equal(result.type,'auth');assert.equal(result.reason,'regex_'+outcome);}
});
test('backoff grows at the configured cadence and caps before multiplication overflows',()=>{
 const p=effectivePolicies({},defaults).policies;assert.deepEqual([0,1,2,3,4,5,6,7,8].map(n=>retryDelaySeconds(p.network,n)),[30,60,120,240,480,960,1920,3600,3600]);assert.equal(retryDelaySeconds(p.network,Number.MAX_SAFE_INTEGER),3600);assert.deepEqual([0,1,2,3,Number.MAX_SAFE_INTEGER].map(n=>retryDelaySeconds(p.service,n)),[300,600,900,900,900]);assert.throws(()=>retryDelaySeconds(p.network,-1));
 const huge={retry:{initialSeconds:Number.MAX_VALUE/2,maxSeconds:Number.MAX_VALUE}};assert.equal(retryDelaySeconds(huge,9),3600);
});
test('fractional seconds round up, finite oversized waits cap and invalid durations or deadlines are rejected',()=>{
 assert.equal(secondsToMilliseconds(0.00001),1);assert.equal(secondsToMilliseconds(0.0011),2);assert.equal(secondsToMilliseconds(2147483.648),3600000);assert.equal(secondsToMilliseconds(Number.MAX_SAFE_INTEGER),3600000);
 for(const value of [0,-1,NaN,Infinity])assert.throws(()=>secondsToMilliseconds(value),/invalid_duration/);
 assert.equal(deadlineAfter(100,1.5),1600);assert.throws(()=>deadlineAfter(8640000000000000,1),/invalid_deadline/);assert.throws(()=>deadlineAfter(NaN,1),/invalid_deadline/);
});
