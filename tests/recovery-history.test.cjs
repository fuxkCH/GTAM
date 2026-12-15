const test=require("node:test"),assert=require("node:assert/strict");
const {readRecoverySnapshot,readRecoveryText}=require("../lib/runtime.cjs");
const {defaults}=require('./fixtures/recovery-config.cjs');
const failure={id:"limit",status:"failed",error:{message:defaults.triggerPatterns[0]},items:[]};
const failed=id=>({id,status:"failed",error:{message:"Error running remote compact task: unexpected status 503 Service Unavailable"},items:[]});
const compact={id:"done",status:"completed",items:[{type:"contextCompaction"}]};
function page(turns,cursor,status="idle"){return {thread:{id:"chat",status:{type:status}},turns,page:{hasMore:!!cursor,nextCursor:cursor}};}
test("recovery reads consecutive failed compactions across history pages",async()=>{
 const requests=[],pages=[page([failed("b"),failed("a")],"older"),page([failure],null)];
 const app={call:async(name,args)=>{assert.equal(name,"read_thread");requests.push(args);return pages.shift();}};
 const snapshot=await readRecoverySnapshot(app,"chat");
 assert.deepEqual(snapshot.turns.map(x=>x.id),["b","a","limit"]);
 assert.equal(requests[1].cursor,"older");assert.ok(requests.every(x=>x.threadId==="chat"));
});
test("a completed compaction can be followed back through its failed attempts",async()=>{
 const pages=[page([compact,failed("a")],"older"),page([failure],null)];
 const snapshot=await readRecoverySnapshot({call:async()=>pages.shift()},"chat");
 assert.deepEqual(snapshot.turns.map(x=>x.id),["done","a","limit"]);
});

test('empty interrupted turns are read across pages before deciding whether an old record matches',async()=>{
 const requests=[],empty=id=>({id,status:'interrupted',error:null,items:[]}),pages=[page([compact,empty('empty-b')],'older'),page([empty('empty-a'),failed('attempt')],'oldest'),page([failure],null)];
 const snapshot=await readRecoverySnapshot({call:async(name,args)=>{requests.push(args);return pages.shift();}},'chat');
 assert.equal(snapshot.evidence.completeness,'complete');assert.deepEqual(snapshot.turns.map(turn=>turn.id),['done','empty-b','empty-a','attempt','limit']);assert.deepEqual(requests.map(args=>args.cursor),[undefined,'older','oldest']);
});

test('history traversal stops when an interrupted turn has content or an error',async()=>{
 for(const extra of [{items:[{type:'userMessage',text:'New work'}]},{items:[{type:'agentMessage',text:'Stopped by user'}]},{error:{message:'Other interruption'}},{evidenceText:'Actual output'}]){
  let calls=0;const snapshot=await readRecoverySnapshot({call:async()=>{calls++;return page([{id:'empty',status:'interrupted',items:[],error:null},{id:'boundary',status:'interrupted',items:[],error:null,...extra}],'older');}},'chat');
  assert.equal(calls,1);assert.equal(snapshot.turns.length,2);
 }
});
test("history lookup stops at unrelated work and never crosses a running chat",async()=>{
 for(const snapshot of [page([failed("a"),{id:"new",status:"completed",items:[]}],"older"),page([failed("a"),failed("b")],"older","active")]){
  let calls=0;await readRecoverySnapshot({call:async()=>{calls++;return snapshot;}},"chat");assert.equal(calls,1);
 }
});
test('classification reads all item pages of the exact interrupted turn',async()=>{
 const {classify}=require('../lib/recovery.cjs'),requests=[],latest={id:'long-turn',status:'failed',items:[{id:'recent',type:'agentMessage',text:'Recent explanation'}],nextItemCursor:'items-older'};
 const app={call:async(name,args)=>{requests.push(args);if(args.itemCursor)return {threadId:'chat',turnId:'long-turn',items:[{id:'old',type:'agentMessage',text:defaults.triggerPatterns[0]}],nextItemCursor:null};return page([latest],null);}};
 const snapshot=await readRecoverySnapshot(app,'chat');assert.equal(snapshot.evidence.completeness,'complete');assert.equal(classify(snapshot,null,defaults).interruptionId,'long-turn');assert.equal(requests[1].itemCursor,'items-older');assert.deepEqual(snapshot.turns[0].items.map(item=>item.id),['old','recent']);
});
test('incomplete item or history pages remain unknown rather than becoming a false no-match',async()=>{
 for(const scenario of ['item-cycle','item-missing','item-source','item-turn','item-read','history-cycle','history-missing','history-empty','history-source']){
  let calls=0;const turn={id:'source-turn',status:'failed',items:[{id:'preview',type:'agentMessage',text:'No trigger in this preview'}],nextItemCursor:'items'};
  const app={call:async(name,args)=>{calls++;assert.ok(calls<6);if(!args.itemCursor&&!args.cursor){if(scenario.startsWith('history'))return page([failed('failed-compact')],scenario==='history-missing'?null:'older');return page([turn],null);}if(args.cursor){if(scenario==='history-source')return {...page([failure],null),thread:{id:'different'}};if(scenario==='history-empty')return page([],null);return page([failed('failed-compact')],'older');}if(scenario==='item-read')throw new Error('connection_lost');return {threadId:scenario==='item-source'?'different':'chat',turnId:scenario==='item-turn'?'different':'source-turn',...(scenario==='item-missing'?{}:{items:[]}),nextItemCursor:scenario==='item-cycle'?'items':null};}};
  if(scenario==='history-missing'){const original=app.call;app.call=async(...args)=>{const value=await original(...args);value.page.hasMore=true;return value;};}
  const result=await readRecoverySnapshot(app,'chat');assert.equal(result.evidence.completeness,'unknown',scenario);assert.ok(result.evidence.reason,scenario);
 }
});
test('oversized assistant previews require exact raw text before returning complete evidence',async()=>{
 const {classify}=require('../lib/recovery.cjs'),snapshot=page([{id:'raw-turn',status:'failed',items:[{id:'big',type:'agentMessage',truncated:true,preview:'short prefix'}]}],null);let reads=0;
 const result=await readRecoverySnapshot({call:async()=>structuredClone(snapshot)},'chat',{readSourceText:async(id,turnId)=>{reads++;assert.equal(id,'chat');assert.equal(turnId,'raw-turn');return 'x'.repeat(25000)+defaults.triggerPatterns[0];}});assert.equal(result.evidence.completeness,'complete');assert.equal(reads,1);assert.equal(classify(result,null,defaults).interruptionId,'raw-turn');
 const unavailable=await readRecoverySnapshot({call:async()=>structuredClone(snapshot)},'chat',{readSourceText:async()=>{throw new Error('missing_raw');}});assert.equal(unavailable.evidence.completeness,'unknown');assert.equal(classify(unavailable,null,defaults),null);
});
test('the raw reader selects only the exact indexed session and completed turn without truncation',async t=>{
 const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),{DatabaseSync}=require('node:sqlite'),root=fs.mkdtempSync(path.join(os.tmpdir(),'gtam-source-evidence-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 const file=path.join(root,'source.jsonl'),db=new DatabaseSync(path.join(root,'state_5.sqlite'));db.exec('CREATE TABLE threads (id TEXT,rollout_path TEXT)');db.prepare('INSERT INTO threads VALUES (?,?)').run('chat',file);db.close();
 const event=(type,turn)=>({type:'event_msg',payload:{type,turn_id:turn}}),message=text=>({type:'response_item',payload:{type:'message',role:'assistant',content:[{type:'output_text',text}]}}),text='完整输出'.repeat(10000)+'trigger';
 const rows=[{type:'session_meta',payload:{id:'chat'}},event('task_started','previous'),message('Do not classify this'),event('task_complete','previous'),event('task_started','selected'),{type:'turn_context',payload:{turn_id:'selected'}},message(text),event('task_complete','selected'),event('task_started','later'),message('Later work')];fs.writeFileSync(file,rows.map(row=>JSON.stringify(row)).join('\n')+'\n');const before=fs.readFileSync(file);assert.equal(await readRecoveryText('chat','selected',root),text);assert.deepEqual(fs.readFileSync(file),before);await assert.rejects(readRecoveryText('other','selected',root),/source_transcript_unavailable/u);
 for(const scenario of ['session','incomplete','turn','partial']){const changed=structuredClone(rows);if(scenario==='session')changed[0].payload.id='other';if(scenario==='incomplete')changed.splice(7);if(scenario==='turn')changed[5].payload.turn_id='other';fs.writeFileSync(file,scenario==='partial'?'{partial':changed.map(row=>JSON.stringify(row)).join('\n')+'\n');await assert.rejects(readRecoveryText('chat','selected',root),/source_transcript_/u,scenario);}
});
test('all unique history pages share one read deadline and cannot run indefinitely',async()=>{
 let now=0,calls=0;const budgets=[];
 const snapshot=await readRecoverySnapshot({call:async(name,args,options)=>{calls++;assert.ok(calls<=4);budgets.push(options?.timeoutMs);now+=40;return page([failed('compact-'+calls)],'cursor-'+calls);}},'chat',{timeoutMs:100,now:()=>now});
 assert.equal(snapshot.evidence.completeness,'unknown');assert.equal(snapshot.evidence.reason,'source_read_timeout');assert.equal(calls,3);assert.deepEqual(budgets,[100,60,20]);
});
test('an unresponsive read returns unknown within the shared deadline',{timeout:300},async()=>{
 const snapshot=await readRecoverySnapshot({call:()=>new Promise(()=>{})},'chat',{timeoutMs:30});assert.equal(snapshot.evidence.completeness,'unknown');assert.equal(snapshot.evidence.reason,'source_read_timeout');
});
test('raw text reconstruction is cancelled by the same source-read deadline',async()=>{
 let cancelled=false;const snapshot=page([{id:'raw',status:'failed',items:[{type:'agentMessage',truncated:true}]}],null);
 const result=await readRecoverySnapshot({call:async()=>snapshot},'chat',{timeoutMs:30,readSourceText:(id,turn,home,{signal})=>new Promise((resolve,reject)=>signal.addEventListener('abort',()=>{cancelled=true;reject(signal.reason);},{once:true}))});assert.equal(result.evidence.reason,'source_read_timeout');assert.equal(cancelled,true);
});
test('duplicate turn identities cannot masquerade as complete source evidence',async()=>{
 const snapshot=await readRecoverySnapshot({call:async()=>page([failure,structuredClone(failure)],null)},'chat');assert.equal(snapshot.evidence.completeness,'unknown');
});
test('a missing raw file rejects without an unhandled stream error',async t=>{
 const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),{DatabaseSync}=require('node:sqlite'),root=fs.mkdtempSync(path.join(os.tmpdir(),'gtam-source-missing-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 const db=new DatabaseSync(path.join(root,'state_5.sqlite'));db.exec('CREATE TABLE threads (id TEXT,rollout_path TEXT)');db.prepare('INSERT INTO threads VALUES (?,?)').run('chat',path.join(root,'missing.jsonl'));db.close();await assert.rejects(readRecoveryText('chat','selected',root),/ENOENT/u);
});
