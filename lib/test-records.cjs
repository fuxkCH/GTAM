const fs=require("node:fs"),path=require("node:path");
const defaultRoot=process.env.COMPACT_TRIGGER_DATA||path.join(process.env.LOCALAPPDATA,"Codex/plugins/compact-on-trigger");
function recordPaths(root=defaultRoot) {return {journal:path.join(root,"model-tests.jsonl"),markdown:path.join(root,"临时模型测试记录.md")};}
function append(file,text) {
 const fd=fs.openSync(file,"a");try{fs.writeFileSync(fd,text,"utf8");fs.fsyncSync(fd);}finally{fs.closeSync(fd);}
}
function cell(value) {return String(value??"—").replace(/&/gu,"&amp;").replace(/</gu,"&lt;").replace(/>/gu,"&gt;").replace(/\|/gu,"\\|").replace(/\r?\n/gu,"<br>");}
function readJournal(file){
 let raw;try{raw=fs.readFileSync(file,"utf8");}catch(error){if(error.code==="ENOENT")return [];throw error;}
 if(!raw)return [];if(!raw.endsWith("\n"))throw new Error("test_journal_incomplete");
 try{return raw.trim().split(/\r?\n/u).map(line=>{const value=JSON.parse(line);if(!value||typeof value!=="object"||Array.isArray(value))throw new Error();return value;});}catch{throw new Error("test_journal_invalid");}
}
function appendRecord(event,root=defaultRoot) {
 fs.mkdirSync(root,{recursive:true});const files=recordPaths(root);
 readJournal(files.journal);
 const time=new Intl.DateTimeFormat("sv-SE",{timeZone:"Asia/Shanghai",year:"numeric",month:"2-digit",day:"2-digit",hour:"2-digit",minute:"2-digit",second:"2-digit",hour12:false}).format(new Date(event.finishedAt||event.at));
 const result=event.result;
 const outcome=event.type==="creation_intent"?"已登记创建意图，等待精确回执："+event.creationId:event.type==="created"?"已登记精确 ID":event.type==="observation"?"已确认测试不再运行；答案仍需独立校验":event.type==="cleanup"?(event.deleted?"聊天已删除":(event.archived?"保留归档：":"保留聊天：")+(event.reason||"删除未确认")):result?.passed===true?"通过":result?.passed===false?"未通过："+(result.reason||"原因未记录"):result?.reason==="historical_acceptance_metadata"?"原验收元数据已记录":"结果未保留";
 const row=[time,event.type==="creation_intent"?"临时会话创建请求":event.type==="created"?"临时聊天创建":event.type==="observation"?"测试运行状态":event.type==="cleanup"?"聊天清理":"测试完成",event.threadId,event.sourceThreadId,[event.model,event.reasoningEffort].filter(Boolean).join(" / "),result?.answer,outcome].map(cell).join(" | ");
 // Commit the reusable journal only after the readable record is durable.
 if(!fs.existsSync(files.markdown)||fs.statSync(files.markdown).size===0)append(files.markdown,"# 临时模型测试记录\n\n时间为测试结束或聊天清理时间，使用北京时间（UTC+08:00）；只保存测试元数据，不保存完整聊天正文。\n\n| 时间 | 事件 | 临时聊天 ID | 来源聊天 ID | 模型 / 推理档位 | 答案 | 结果或原因 |\n| --- | --- | --- | --- | --- | --- | --- |\n");
 append(files.markdown,"| "+row+" |\n");
 append(files.journal,JSON.stringify(event)+"\n");
}
function findRecord(threadId,context,root=defaultRoot) {
 const file=recordPaths(root).journal;if(!fs.existsSync(file))return;
 const records=readJournal(file);
 const owned=records.filter(row=>(threadId==null?!!context.requestKey:row.threadId===threadId)&&Object.entries(context).every(([key,value])=>row[key]===value));
 const test=owned.findLast(row=>row.type==="test"),creation=owned.findLast(row=>row.type==="created"),intent=context.creationId||context.requestKey?records.findLast(row=>row.type==="creation_intent"&&row.createdBy==="compact-on-trigger"&&Object.entries(context).every(([key,value])=>row[key]===value)):undefined;if(test||creation||intent)return {result:test?.result,creation,intent,deleted:owned.some(row=>row.type==="cleanup"&&row.deleted===true)};
}
function pendingTestRecords(root=defaultRoot){
 const tests=new Map(),intents=new Map(),keys=['sourceThreadId','callerThreadId','settingsHash','promptHash','model','reasoningEffort'];
 for(const row of readJournal(recordPaths(root).journal)){
  if(row.type==="creation_intent"&&row.createdBy==="compact-on-trigger")intents.set(row.creationId,row);
  const intent=intents.get(row.creationId);if(row.type==="created"&&row.createdBy==="compact-on-trigger"&&intent&&keys.every(key=>row[key]===intent[key])&&row.creation?.directoryName===intent.directoryName)intents.delete(row.creationId);
  if(row.type==="created"&&row.createdBy==="compact-on-trigger")tests.set(row.threadId,{creation:row,threadId:row.threadId});
  const test=tests.get(row.threadId);if(!test||keys.some(key=>row[key]!==test.creation[key]))continue;
  if(row.type==="test")test.result=row.result;
  if(row.type==="observation"&&row.lifecycle==="completed"||row.type==="cleanup"&&row.deleted===true)test.inactive=true;
 }
 return [...tests.values()].filter(test=>!test.inactive&&test.result?.lifecycle!=="completed").concat([...intents.values()].map(intent=>({intent})));
}
module.exports={appendRecord,findRecord,recordPaths,pendingTestRecords,readJournal};
