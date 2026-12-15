const test=require('node:test');
const assert=require('node:assert/strict');
const {TaskScheduler,inspectionIntervalSeconds}=require('../lib/task-scheduler.cjs');

function clock(start=0){
  let now=start;const timers=[];
  return {now:()=>now,advance(ms){now+=ms;},timers,setTimeout(fn,ms){const item={fn,ms,active:true};timers.push(item);return item;},clearTimeout(item){if(item)item.active=false;},async fire(){const item=timers.find(v=>v.active);if(!item)return;item.active=false;await item.fn();}};
}

test('chooses the nearest scan, inspection and retry deadline',async()=>{
  const t=clock(1000),calls=[],tasks=[{jobKey:'retry-a',nextAttemptAt:new Date(1000+7000).toISOString(),updatedAt:'1',phase:'waiting_retry'}];
  const scheduler=new TaskScheduler({config:()=>({enabled:true,scanEnabled:true,scanIntervalSeconds:30,goalInspection:{enabled:true,intervalMode:'independent',intervalSeconds:20}}),now:t.now,setTimeout:t.setTimeout,clearTimeout:t.clearTimeout,scan:async()=>calls.push('scan'),inspect:async()=>calls.push('inspect'),retry:async due=>calls.push(['retry',due.map(v=>v.jobKey)]),listTasks:()=>tasks});
  await scheduler.start({immediate:false});
  assert.equal(t.timers.at(-1).ms,7000);
  t.advance(7000);await t.fire();assert.deepEqual(calls,[['retry',['retry-a']]]);
  assert.equal(t.timers.at(-1).ms,13000);
});

test('a newly registered one-second retry wakes before the 300-second discovery scan',async()=>{
  const t=clock(),calls=[],tasks=[];
  const scheduler=new TaskScheduler({config:()=>({enabled:true,scanEnabled:true,scanIntervalSeconds:300}),
    now:t.now,setTimeout:t.setTimeout,clearTimeout:t.clearTimeout,scan:async()=>calls.push('scan'),
    retry:async due=>calls.push(due[0].jobKey),listTasks:()=>tasks});
  await scheduler.start({immediate:false});
  assert.equal(t.timers.at(-1).ms,300000);
  tasks.push({jobKey:'service',phase:'waiting_retry',nextAttemptAt:new Date(1000).toISOString()});
  scheduler.refresh();
  assert.equal(t.timers.at(-1).ms,1000);
  t.advance(999);scheduler.refresh();
  assert.equal(t.timers.at(-1).ms,1);
  t.advance(1);await t.fire();
  assert.deepEqual(calls,['service']);
  assert.equal(t.timers.at(-1).ms,299000);
  scheduler.stop();
});

test('runs the startup scan once and never overlaps a running scan',async()=>{
  const t=clock(),calls=[];let release;const blocked=new Promise(resolve=>release=resolve);
  const scheduler=new TaskScheduler({config:()=>({enabled:true,scanEnabled:true,scanIntervalSeconds:30,goalInspection:{enabled:false}}),now:t.now,setTimeout:t.setTimeout,clearTimeout:t.clearTimeout,scan:async()=>{calls.push('start');await blocked;calls.push('end');},listTasks:()=>[]});
  const first=scheduler.start();await Promise.resolve();assert.deepEqual(calls,['start']);scheduler.wake();await Promise.resolve();assert.deepEqual(calls,['start']);release();await first;assert.deepEqual(calls,['start','end']);assert.equal(t.timers.length,1);
  scheduler.stop();
});

test('overdue work schedules one fresh interval instead of catch-up loops',async()=>{
  const t=clock(0),calls=[];const scheduler=new TaskScheduler({config:()=>({enabled:true,scanEnabled:true,scanIntervalSeconds:30,goalInspection:{enabled:false}}),now:t.now,setTimeout:t.setTimeout,clearTimeout:t.clearTimeout,scan:async()=>{calls.push(t.now());t.advance(100000);},listTasks:()=>[]});
  await scheduler.start({immediate:true});assert.deepEqual(calls,[0]);assert.equal(t.timers.at(-1).ms,30000);t.advance(30000);await t.fire();assert.deepEqual(calls,[0,130000]);assert.equal(t.timers.at(-1).ms,30000);
});

test('inspection period follows scan multiplier or independent seconds',()=>{
  assert.equal(inspectionIntervalSeconds({scanIntervalSeconds:300,goalInspection:{enabled:true,intervalMode:'scan_multiple',scanMultiplier:2,intervalSeconds:999}}),600);
  assert.equal(inspectionIntervalSeconds({scanIntervalSeconds:300,goalInspection:{enabled:true,intervalMode:'independent',scanMultiplier:2,intervalSeconds:90}}),90);
  assert.equal(inspectionIntervalSeconds({scanIntervalSeconds:300,goalInspection:{enabled:false,intervalMode:'independent',intervalSeconds:90}}),null);
});

test('wake cancels a long wait and arms one immediate pass',async()=>{
  const t=clock(),calls=[];const scheduler=new TaskScheduler({config:()=>({enabled:true,scanEnabled:true,scanIntervalSeconds:3600,goalInspection:{enabled:false}}),now:t.now,setTimeout:t.setTimeout,clearTimeout:t.clearTimeout,scan:async()=>calls.push('scan'),listTasks:()=>[]});
  await scheduler.start({immediate:false});assert.equal(t.timers.at(-1).ms,3600000);scheduler.wake();assert.equal(t.timers.at(-1).ms,0);await t.fire();assert.deepEqual(calls,['scan']);
});

test('refresh applies changed periods without running work and wakes the new deadline',async()=>{
  const t=clock(),calls=[];let settings={enabled:true,scanEnabled:true,scanIntervalSeconds:300,goalInspection:{enabled:true,intervalMode:'independent',intervalSeconds:600}};
  const scheduler=new TaskScheduler({config:()=>settings,now:t.now,setTimeout:t.setTimeout,clearTimeout:t.clearTimeout,scan:async()=>calls.push('scan'),inspect:async()=>calls.push('inspect'),listTasks:()=>[]});
  await scheduler.start({immediate:false});assert.equal(t.timers.at(-1).ms,300000);
  settings={...settings,scanIntervalSeconds:90,goalInspection:{...settings.goalInspection,intervalSeconds:120}};scheduler.refresh();
  assert.equal(t.timers.at(-1).ms,90000);assert.deepEqual(calls,[]);
});

test('retry schedule ignores terminal task records',async()=>{
  const t=clock(1000),calls=[],tasks=[{jobKey:'done',phase:'resolved',nextAttemptAt:new Date(2000).toISOString()},{jobKey:'pending',phase:'waiting_retry',nextAttemptAt:new Date(4000).toISOString()}];
  const scheduler=new TaskScheduler({config:()=>({enabled:true,scanEnabled:false,goalInspection:{enabled:false}}),now:t.now,setTimeout:t.setTimeout,clearTimeout:t.clearTimeout,retry:async due=>calls.push(due.map(task=>task.jobKey)),listTasks:()=>tasks});
  await scheduler.start({immediate:false});assert.equal(t.timers.at(-1).ms,3000);t.advance(3000);await t.fire();assert.deepEqual(calls,[['pending']]);
});

test('a failed retry is delayed to the next configured scan instead of spinning',async()=>{
  const t=clock(1000),tasks=[{jobKey:'retry',phase:'waiting_retry',nextAttemptAt:new Date(1000).toISOString()}],errors=[];
  const scheduler=new TaskScheduler({config:()=>({enabled:true,scanEnabled:false,scanIntervalSeconds:30,goalInspection:{enabled:false}}),now:t.now,setTimeout:t.setTimeout,clearTimeout:t.clearTimeout,retry:async()=>{throw new Error('temporary');},listTasks:()=>tasks,onError:error=>errors.push(error.message)});
  await scheduler.start({immediate:false});assert.equal(t.timers.at(-1).ms,0);await t.fire();assert.deepEqual(errors,['temporary']);assert.equal(t.timers.at(-1).ms,30000);
});

test('disabled plugin leaves due retries parked without spinning or running them',async()=>{
  const t=clock(1000),tasks=[{jobKey:'retry',phase:'waiting_retry',nextAttemptAt:new Date(1000).toISOString()}];let retries=0;
  const scheduler=new TaskScheduler({config:()=>({enabled:false,scanEnabled:true,scanIntervalSeconds:30,goalInspection:{enabled:true,intervalSeconds:30,intervalMode:'independent'}}),now:t.now,setTimeout:t.setTimeout,clearTimeout:t.clearTimeout,retry:async()=>retries++,listTasks:()=>tasks});
  await scheduler.start({immediate:false});assert.equal(t.timers.length,0);assert.equal(retries,0);scheduler.stop();
});
test('restart reconciles persisted in-flight phases once even when periodic discovery is disabled',async()=>{
  const t=clock(1000),calls=[],tasks=['queued','preparing_command','command_pending','testing','pause_pending','resume_pending','reconcile_pending'].map(phase=>({jobKey:phase,phase,nextAttemptAt:null,updatedAt:'persisted'}));
  tasks.push({jobKey:'future',phase:'waiting_retry',nextAttemptAt:5000},{jobKey:'wrong-answer',phase:'not_restored',nextAttemptAt:null,wakeOn:'scan'},{jobKey:'manual',phase:'manual_review',nextAttemptAt:null});
  const scheduler=new TaskScheduler({config:()=>({enabled:true,scanEnabled:false,scanIntervalSeconds:30,goalInspection:{enabled:false}}),now:t.now,setTimeout:t.setTimeout,clearTimeout:t.clearTimeout,retry:async due=>calls.push(due.map(value=>value.jobKey)),listTasks:()=>tasks});
  await scheduler.start();assert.equal(calls.length,1);assert.equal(calls[0].length,7);assert.equal(calls[0].includes('wrong-answer'),false);assert.equal(t.timers.at(-1).ms,4000);scheduler.refresh();assert.equal(t.timers.at(-1).ms,4000);scheduler.stop();
});
