const test=require('node:test'),assert=require('node:assert/strict');
const {scheduleTimeout,waitForThreadState}=require('../lib/thread-events.cjs');
const {EventEmitter}=require('node:events');
const {Scheduler,defaults}=require('../lib/recovery.cjs');
const max=3600000;
function clock(){
 let now=0,sequence=0;const pending=new Map(),delays=[];
 return {now:()=>now,pending,delays,setTimeout(f,ms){const id=++sequence;pending.set(id,{f,ms});delays.push(ms);return id;},clearTimeout:id=>pending.delete(id),advance:ms=>now+=ms,fire(){const [id,timer]=pending.entries().next().value;pending.delete(id);return timer.f();}};
}
test('oversized waits are reset to one hour and complete once at that limit',()=>{
 for(const duration of [max,max+1,2**31]){
  const timer=clock();let calls=0;const cancel=scheduleTimeout(()=>++calls,duration,timer);
  assert.equal(timer.delays[0],max);timer.advance(max);timer.fire();assert.equal(calls,1);
  assert.equal(timer.pending.size,0);cancel();assert.equal(calls,1);
 }
});
test('elapsed time is monotonic and an early wake never shortens the wait',()=>{
 const timer=clock();let calls=0;const original=Date.now;let wall=original();Date.now=()=>wall;
 try{scheduleTimeout(()=>calls++,30000,timer);wall+=86400000;timer.advance(5000);timer.fire();assert.equal(calls,0);assert.equal(timer.delays.at(-1),25000);wall-=172800000;timer.advance(25000);timer.fire();assert.equal(calls,1);}finally{Date.now=original;}
});
test('cancel after an early wake also prevents a stale callback from running the action',()=>{
 const timer=clock();let calls=0;const cancel=scheduleTimeout(()=>calls++,max+1,timer);timer.advance(max/2);timer.fire();const stale=[...timer.pending.values()][0].f;cancel();cancel();timer.advance(max/2);stale();assert.equal(calls,0);assert.equal(timer.pending.size,0);
});
test('invalid waits are rejected without arming a timer',()=>{
 const timer=clock();for(const value of [-1,NaN,Infinity,'3000'])assert.throws(()=>scheduleTimeout(()=>{},value,timer),/invalid_timeout/u);assert.equal(timer.pending.size,0);
});
test('a positive sub-millisecond duration is rounded up instead of rejected',()=>{
 const timer=clock();let calls=0;scheduleTimeout(()=>calls++,0.01,timer);assert.equal(timer.delays[0],1);timer.advance(1);timer.fire();assert.equal(calls,1);
});
test('thread-state timeout caps at one hour and retains subscriptions until the limit',async()=>{
 const timer=clock(),watcher=new EventEmitter();let closed=0;watcher.close=()=>closed++;
 const waiting=waitForThreadState(async()=>({done:false}),'owned-test',{timeoutMs:max+1,predicate:s=>s.done,root:'fixture',rolloutPath:null,timers:timer,watch:()=>watcher});
 await new Promise(resolve=>setImmediate(resolve));assert.equal(timer.delays[0],max);timer.advance(max/2);timer.fire();assert.equal(closed,0);timer.advance(max/2);timer.fire();assert.equal(await waiting,false);assert.equal(closed,1);assert.equal(timer.pending.size,0);
});
test('aborting a capped thread-state wait clears both its timer and storage subscription',async()=>{
 const timer=clock(),watcher=new EventEmitter(),signal=new AbortController();let closed=0;watcher.close=()=>closed++;
 const waiting=waitForThreadState(async()=>({done:false}),'owned-test',{timeoutMs:max+1,predicate:s=>s.done,root:'fixture',rolloutPath:null,timers:timer,signal:signal.signal,watch:()=>watcher});
 await new Promise(resolve=>setImmediate(resolve));signal.abort();assert.equal(await waiting,false);assert.equal(timer.pending.size,0);assert.equal(closed,1);
});
test('the scanner caps an oversized interval and stop cancels its next wait',async()=>{
 const timer=clock();let calls=0;const scheduler=new Scheduler(async()=>calls++,()=>({...defaults,enabled:true,scanIntervalSeconds:(max+1000)/1000}),timer);
 await scheduler.start();assert.equal(calls,1);assert.equal(timer.delays.at(-1),max);timer.advance(max);await timer.fire();assert.equal(calls,2);assert.equal(timer.delays.at(-1),max);scheduler.stop();assert.equal(timer.pending.size,0);
});
test('an overlong scan schedules one future cycle instead of an immediate catch-up loop',async()=>{
 const timer=clock();let calls=0;const scheduler=new Scheduler(async()=>{calls++;timer.advance(400000);},()=>({...defaults,enabled:true}),timer);
 await scheduler.start();assert.equal(calls,1);assert.equal(timer.delays.at(-1),300000);timer.advance(300000);await timer.fire();assert.equal(calls,2);assert.equal(timer.delays.at(-1),300000);scheduler.stop();
});
