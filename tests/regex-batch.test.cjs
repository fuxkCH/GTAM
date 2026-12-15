const test=require('node:test'),assert=require('node:assert/strict'),threads=require('node:worker_threads');
let workers=0;const Worker=threads.Worker;threads.Worker=class extends Worker{constructor(...args){super(...args);workers++;}};
const {matchBatches,matches,defaults}=require('../lib/recovery.cjs');threads.Worker=Worker;
const regex=patterns=>({matchMode:'regex',caseSensitive:false,triggerPatterns:patterns}),contains=patterns=>({matchMode:'contains',caseSensitive:false,triggerPatterns:patterns});
test('contains preserves meaningful spaces and never starts a regex worker',()=>{
 const before=workers;assert.deepEqual(matchBatches('A B',{auth:contains(['']),context:contains(['a b']),network:{...contains(['a b']),caseSensitive:true}}),{auth:'no_match',context:'match',network:'no_match'});assert.equal(workers,before);assert.equal(matches('A B',{...defaults,triggerPatterns:['a b']}),true);
});
test('one worker returns distinct outcomes for the entire classification batch',()=>{
 const before=workers,result=matchBatches('Limit 123',{auth:regex(['(']),context:regex(['limit [0-9]+']),network:regex(['offline']),service:contains(['unavailable'])});
 assert.deepEqual(result,{service:'no_match',auth:'invalid',context:'match',network:'no_match'});assert.equal(workers-before,1);
});
test('a batch has one total 250ms deadline rather than a deadline for every expression',()=>{
 const before=workers,input=Object.fromEntries(Array.from({length:8},(_,i)=>['category'+i,regex(['(a+)+$'])])),started=Date.now(),result=matchBatches('a'.repeat(12000)+'!',input);
 assert.ok(Date.now()-started<1000,'batch timeout multiplied by category count');assert.equal(workers-before,1);assert.ok(Object.values(result).every(value=>value==='timeout'));
});
test('validation compiles every regex including disabled categories without testing the sample',()=>{
 const before=workers,result=matchBatches('a'.repeat(12000)+'!',{auth:{...regex(['valid','(']),enabled:false},context:regex(['(a+)+$'])},{validateOnly:true});assert.deepEqual(result,{auth:'invalid',context:'no_match'});assert.equal(workers-before,1);
});
