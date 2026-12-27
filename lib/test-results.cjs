const fs=require('node:fs');
const path=require('node:path');
const {hash,readJson,writeJson}=require('./recovery.cjs');
const {recordPaths,readJournal}=require('./test-records.cjs');
const {readHookRecords}=require('./hook-records.cjs');
const {acquireRecordLock}=require('./project-failure-record.cjs');
const {messages,resolveLanguage}=require('./i18n.cjs');
const pendingOpens=new Map();
const resultsResourceUri='ui://gtam/test-results.html';

function resultPaths(root,threadId){
 if(typeof threadId!=='string'||!threadId.trim())throw new Error('test_results_thread_required');
 const directory=path.join(root,'test-results',hash(threadId));
 return {directory,index:path.join(directory,'index.json'),markdown:path.join(directory,'GTAM-test-results.md')};
}

function resultRows(records,threadId,links){
 const tests=new Map();
 for(const row of records){
  if(row.type!=='test'||!row.threadId||typeof row.result?.passed!=='boolean')continue;
  const linked=links.some(link=>link.threadId===row.threadId&&link.proofHash===row.result.proofHash&&link.sourceThreadId===row.sourceThreadId);
  if(row.sourceThreadId!==threadId&&!linked)continue;
  const time=Date.parse(row.finishedAt||row.at);
  if(!Number.isFinite(time))continue;
  const previous=tests.get(row.threadId);
  if(previous&&previous.result.proofHash&&previous.result.proofHash===row.result.proofHash)continue;
  tests.set(row.threadId,{...row,time});
 }
 return [...tests.values()].sort((a,b)=>b.time-a.time);
}

function resultsData(rows,hooks,threadId,language,timeZone){
 const words=messages(language);
 const formatter=new Intl.DateTimeFormat('sv-SE',{
  timeZone,year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit',hour12:false
 });
 const zone=formatter.resolvedOptions().timeZone;
 const outcomes={passed:words.testResultsPassed,failed:words.testResultsFailed,incomplete:words.testResultsIncomplete};
 const history=rows.map(row=>{
  const outcome=row.result.validity==='invalid'?'incomplete':row.result.passed?'passed':'failed';
  const answer=row.result.answer;
  const result=answer==null||answer===''?outcomes[outcome]:words.testResultsAnswer.replace('{outcome}',outcomes[outcome]).replace('{answer}',()=>String(answer));
  return {event:words.testResultsTest,time:row.time,result,outcome};
 });
 const hookLabels={no_match:words.hookResultsNoMatch,disabled:words.hookResultsDisabled,recursive:words.hookResultsRecursive};
 for(const row of hooks){
  if(row.threadId!==threadId||!['Stop','PostModelRequest'].includes(row.event))continue;
  const time=Date.parse(row.finishedAt);
  if(!Number.isFinite(time))continue;
  const failed=row.status==='failed'||typeof row.status==='string'&&row.status.endsWith('_failed');
  const result=failed?words.hookResultsFailed:hookLabels[row.status]||words['status.'+row.status]||words.hookResultsCompleted;
  const event=row.errorCode||(row.event==='PostModelRequest'?words.hookResultsModelRequest:row.event);
  history.push({event,hook:row.event,time,result,outcome:failed?'failed':'completed'});
 }
 history.sort((a,b)=>b.time-a.time);
 return {
  language:resolveLanguage(language),title:words.testResultsTitle,
  zone:words.testResultsZone.replace('{zone}',zone),empty:words.testResultsEmpty,
  timeHeading:words.testResultsTime,outcomeHeading:words.testResultsOutcome,
  outcomes,eventHeading:words.testResultsEvent,olderLabel:words.testResultsOlder,
  // The combined timeline shows ten recent events before the older-history disclosure.
  recentLimit:10,
  history:history.map(row=>({...row,time:formatter.format(new Date(row.time))})),
  rows:rows.map(row=>({time:formatter.format(new Date(row.time)),outcome:row.result.validity==='invalid'?'incomplete':row.result.passed?'passed':'failed'}))
 };
}

function readTestResults(root,threadId,{language='auto',timeZone}={}){
 const files=resultPaths(root,threadId),index=readJson(files.index);
 const rows=resultRows(readJournal(recordPaths(root).journal),threadId,index?.links||[]);
 return resultsData(rows,readHookRecords(root,threadId),threadId,language,timeZone);
}

function renderResults(data){
 const lines=['# '+data.title,'',data.zone,''];
 if(!data.history.length)return lines.concat(data.empty,'').join('\n');
 const escape=value=>String(value).replace(/&/gu,'&amp;').replace(/</gu,'&lt;').replace(/>/gu,'&gt;').replace(/([\\`*_[\]|])/gu,'\\$1').replace(/\r?\n/gu,'<br>');
 const table=rows=>{
  lines.push('| '+data.eventHeading+' | '+data.timeHeading+' | '+data.outcomeHeading+' |','| --- | --- | --- |');
  for(const row of rows)lines.push('| '+[row.event,row.time,row.result].map(escape).join(' | ')+' |');
 };
 table(data.history.slice(0,data.recentLimit));
 const older=data.history.slice(data.recentLimit);
 if(older.length){
  lines.push('','<details>','<summary>'+data.olderLabel.replace('{count}',older.length)+'</summary>','');
  table(older);lines.push('','</details>');
 }
 return lines.concat('').join('\n');
}

function writeResults(root,threadId,{language='auto',timeZone,state,automatic=false}={}){
 const files=resultPaths(root,threadId);
 fs.mkdirSync(files.directory,{recursive:true});
 const release=acquireRecordLock(files.index+'.lock');
 if(!release)throw new Error('test_results_busy');
 try{
  const index=readJson(files.index)||{links:[],opened:false};
  const records=readJournal(recordPaths(root).journal);
  const result=state?.goalTest||state?.test;
  const representativeId=state?.inspectionGroup?.representativeId;
  if(result?.proofHash&&representativeId&&representativeId!==threadId){
   const committed=records.findLast(row=>row.type==='test'&&row.sourceThreadId===representativeId&&row.threadId===result.threadId&&row.result?.proofHash===result.proofHash);
   if(committed&&!index.links.some(link=>link.threadId===result.threadId&&link.proofHash===result.proofHash)){
    index.links.push({threadId:result.threadId,proofHash:result.proofHash,sourceThreadId:representativeId});
   }
  }
  const rows=resultRows(records,threadId,index.links);
  const data=resultsData(rows,readHookRecords(root,threadId),threadId,resolveLanguage(language),timeZone);
  if(automatic&&!data.history.length)return {status:'empty',path:files.markdown};
  const content=renderResults(data);
  const temporary=files.markdown+'.'+process.pid+'.tmp';
  try{fs.writeFileSync(temporary,content,{encoding:'utf8',mode:0o600});fs.renameSync(temporary,files.markdown);}
  finally{try{fs.unlinkSync(temporary);}catch{}}
  writeJson(files.index,index);
  return {status:'updated',path:files.markdown,opened:index.opened};
 }finally{release();}
}

async function openTestResults(app,root,threadId,options={}){
 const result=writeResults(root,threadId,options);
 if(result.status==='empty'||options.automatic&&result.opened)return result;
 if(pendingOpens.has(result.path))return pendingOpens.get(result.path);
 const opening=(async()=>{
  const response=await app.call('open_in_codex',{
   target:{type:'file',path:result.path},threadId,placement:'right'
  },{timeoutMs:options.timeoutMs});
  if(!['opened','queued'].includes(response?.status))throw new Error('test_results_open_unconfirmed');
  const files=resultPaths(root,threadId),release=acquireRecordLock(files.index+'.lock');
  if(!release)throw new Error('test_results_busy');
  try{writeJson(files.index,{...readJson(files.index),opened:true});}
  finally{release();}
  return {...result,status:response.status};
 })();
 pendingOpens.set(result.path,opening);
 try{return await opening;}
 finally{pendingOpens.delete(result.path);}
}

function testResultsTool(language='auto'){
 const words=messages(language);
 return {
  name:'gtam_test_results_open',title:words.testResultsTitle,description:words.testResultsToolHelp,
  inputSchema:{type:'object',properties:{threadId:{type:'string',minLength:1}},required:['threadId'],additionalProperties:false},
  annotations:{readOnlyHint:false,destructiveHint:false,openWorldHint:false}
 };
}

function testResultsViewTool(language='auto'){
 const words=messages(language);
 return {
  name:'gtam_test_results_view',title:words.testResultsTitle,description:words.testResultsViewHelp,
  inputSchema:{type:'object',properties:{},additionalProperties:false},
  annotations:{readOnlyHint:true,destructiveHint:false,openWorldHint:false},
  _meta:{ui:{resourceUri:resultsResourceUri,visibility:['app']},'openai/ui':{entrypoints:[{type:'thread'}]}}
 };
}

function testResultsThread(meta){
 const ids=[meta?.threadId,meta?.thread_id].filter(value=>value!==undefined);
 if(!ids.length||ids.some(value=>typeof value!=='string'||!value.trim()))throw new Error('test_results_thread_required');
 if(ids.some(value=>value!==ids[0]))throw new Error('test_results_thread_mismatch');
 return ids[0];
}

function testResultsResource(language='auto'){
 const words=messages(language);
 const labels={loading:words.testResultsLoading,failed:words.testResultsLoadFailed};
 const json=JSON.stringify(labels).replace(/</gu,'\\u003c');
 const text=fs.readFileSync(path.join(__dirname,'../ui/test-results.html'),'utf8').replace('/* GTAM_LABELS */ {}',json);
 return {uri:resultsResourceUri,name:words.testResultsTitle,mimeType:'text/html;profile=mcp-app',text,_meta:{ui:{prefersBorder:false,csp:{connectDomains:[],resourceDomains:[]}}}};
}

module.exports={resultPaths,writeResults,openTestResults,testResultsTool,readTestResults,testResultsViewTool,testResultsThread,testResultsResource};
