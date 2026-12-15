const test=require('node:test'),assert=require('node:assert/strict');
const {RecoveryQueue}=require('../lib/task-scheduler.cjs');
test('slow work does not block registration, duplicate work stays bounded and due order is stable',async()=>{
 let release,started;const held=new Promise(resolve=>release=resolve),first=new Promise(resolve=>started=resolve),calls=[];
 const queue=new RecoveryQueue({execute:async job=>{calls.push(job.jobKey);if(job.jobKey==='first'){started();await held;}return {status:'recovered'};}});
 try{queue.enqueue([{jobKey:'first',id:'a',dueAt:0}]);await first;
  for(let i=0;i<1000;i++)queue.enqueue([{jobKey:'first',id:'a',dueAt:0},{jobKey:'later',id:'b',dueAt:20},{jobKey:'earlier',id:'c',dueAt:10},{jobKey:'same-time',id:'d',dueAt:10}]);
  assert.equal(queue.size,4);assert.deepEqual(calls,['first']);
 }finally{release();await queue.idle();}
 assert.deepEqual(calls,['first','earlier','same-time','later']);assert.equal(queue.size,0);
});
test('shutdown waits for started work and leaves queued work durable for the next process',async()=>{
 let release,started;const held=new Promise(resolve=>release=resolve),first=new Promise(resolve=>started=resolve),calls=[];
 const queue=new RecoveryQueue({execute:async job=>{calls.push(job.jobKey);started();await held;}});queue.enqueue([{jobKey:'a'},{jobKey:'b'}]);await first;
 let stopped=false;const closing=queue.stop().then(()=>stopped=true);await Promise.resolve();assert.equal(stopped,false);assert.deepEqual(calls,['a']);assert.equal(queue.enqueue([{jobKey:'c'}]),false);release();await closing;assert.deepEqual(calls,['a']);
});
test('one failed task cannot discard later jobs or produce an unhandled rejection',async()=>{
 const calls=[],errors=[],queue=new RecoveryQueue({execute:async job=>{calls.push(job.jobKey);if(job.jobKey==='bad')throw new Error('fixture_failure');},onError:(error,job)=>errors.push([error.message,job.jobKey])});
 queue.enqueue([{jobKey:'bad'},{jobKey:'good'}]);await queue.idle();assert.deepEqual(calls,['bad','good']);assert.deepEqual(errors,[['fixture_failure','bad']]);assert.equal(queue.size,0);
});
