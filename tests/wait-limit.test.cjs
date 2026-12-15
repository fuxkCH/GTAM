const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {normaliseConfig}=require('../lib/config.cjs'),{readSettings,updateSettings}=require('../lib/settings.cjs');
const {secondsToMilliseconds,retryDelaySeconds}=require('../lib/exception-policy.cjs'),{scheduleTimeout}=require('../lib/thread-events.cjs');
test('service retries clamp to 900 seconds and other waits to 3600 without changing counts or raw input',()=>{
 const raw={scanIntervalSeconds:7200,waitForIdleSeconds:7200,completionTimeoutSeconds:7200,compactObservationSeconds:7200,uiTimeoutSeconds:7200,composerRetryIntervalSeconds:7200,inputIdleSeconds:7200,composerRetryAttempts:5000,goalTest:{timeoutSeconds:7200},goalInspection:{intervalSeconds:7200,scanMultiplier:5000},exceptionPolicies:{network:{retry:{initialSeconds:7200,maxSeconds:9000},execution:{composerRetryIntervalSeconds:7200,uiTimeoutSeconds:7200}},auth:{execution:{composerRetryIntervalSeconds:7200,uiTimeoutSeconds:7200}},service:{retry:{intervalSeconds:7200},execution:{composerRetryIntervalSeconds:7200,uiTimeoutSeconds:7200}}}},before=structuredClone(raw),c=normaliseConfig(raw);
 for(const key of ['scanIntervalSeconds','waitForIdleSeconds','completionTimeoutSeconds','compactObservationSeconds','uiTimeoutSeconds','composerRetryIntervalSeconds','inputIdleSeconds'])assert.equal(c[key],3600,key);
 assert.equal(c.goalTest.timeoutSeconds,3600);assert.equal(c.goalInspection.intervalSeconds,3600);assert.equal(c.goalInspection.scanMultiplier,5000);assert.equal(c.composerRetryAttempts,5000);
 for(const p of Object.values(c.exceptionPolicies)){assert.equal(p.execution.uiTimeoutSeconds,3600);assert.equal(p.execution.composerRetryIntervalSeconds,3600);if(p.retry)for(const [key,v] of Object.entries(p.retry))if(key!=='maxAttempts')assert.equal(v,key==='intervalSeconds'?900:3600,key);}
 assert.deepEqual(raw,before);assert.equal(secondsToMilliseconds(c.scanIntervalSeconds*c.goalInspection.scanMultiplier),3600000);
});
test('saving oversized waits persists 3600 in old and new paths and retains unrelated data',t=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'gtam-wait-limit-')),file=path.join(root,'config.json');t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 fs.writeFileSync(file,JSON.stringify({enabled:false,completionTimeoutSeconds:9000,custom:{intervalSeconds:9000},exceptionPolicies:{context:{execution:{uiTimeoutSeconds:12}},network:{retry:{custom:'keep'}}}}));
 const before=readSettings(file),p=updateSettings({expectedVersion:before.version,set:{scanIntervalSeconds:7200,serviceRetryIntervalSeconds:7200,uiTimeoutSeconds:7200,networkRetryInitialSeconds:7200,networkRetryMaxSeconds:9000,goalTestTimeoutSeconds:7200,goalInspectionIntervalSeconds:7200,composerRetryAttempts:5000}},file),raw=JSON.parse(fs.readFileSync(file));
 assert.equal(p.values.serviceRetryIntervalSeconds,900);
 assert.equal(raw.exceptionPolicies.service.retry.intervalSeconds,900);
 assert.equal(p.values.scanIntervalSeconds,3600);assert.equal(p.values.uiTimeoutSeconds,3600);assert.equal(p.values.goalTestTimeoutSeconds,3600);assert.equal(raw.scanIntervalSeconds,3600);assert.equal(raw.exceptionPolicies.context.execution.uiTimeoutSeconds,3600);assert.equal(raw.exceptionPolicies.network.retry.initialSeconds,3600);assert.equal(raw.exceptionPolicies.network.retry.maxSeconds,3600);assert.equal(raw.goalTest.timeoutSeconds,3600);assert.equal(raw.goalInspection.intervalSeconds,3600);assert.equal(raw.completionTimeoutSeconds,3600);assert.equal(raw.composerRetryAttempts,5000);assert.deepEqual(raw.custom,{intervalSeconds:9000});assert.equal(raw.exceptionPolicies.network.retry.custom,'keep');
});
test('runtime conversions, backoff and individual timers also cap finite oversized waits',()=>{
 for(const seconds of [3600,3600.1,7200,Number.MAX_VALUE])assert.equal(secondsToMilliseconds(seconds),3600000);
 assert.equal(retryDelaySeconds({retry:{initialSeconds:7200,maxSeconds:9000}},10),3600);assert.equal(retryDelaySeconds({retry:{intervalSeconds:7200}},2),900);
 const waits=[];const timers={now:()=>0,setTimeout:(_,ms)=>{waits.push(ms);return 1;},clearTimeout:()=>{}};for(const ms of [3600000,3600001,2**31,Number.MAX_VALUE])scheduleTimeout(()=>{},ms,timers)();assert.deepEqual(waits,[3600000,3600000,3600000,3600000]);
});
