const {workerData}=require("node:worker_threads");
const state=new Int32Array(workerData.signal);
for(let index=0;index<workerData.batches.length;index++){
 const batch=workerData.batches[index];let outcome=2;
 try{
  const expressions=batch.patterns.filter(Boolean).map(pattern=>new RegExp(pattern,batch.flags));
  if(!workerData.validateOnly&&expressions.some(expression=>expression.test(workerData.text)))outcome=1;
 }catch{outcome=3;}
 Atomics.store(state,index+1,outcome);
}
Atomics.store(state,0,1);Atomics.notify(state,0);
