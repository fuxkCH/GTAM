const fs=require("node:fs"),path=require("node:path"),os=require("node:os");
const {hash,acquireLock}=require("./recovery.cjs"),{describe}=require("./recovery-status.cjs");
const recordName="Goal恢复失败记录.md",owner="<!-- compact-on-trigger:goal-recovery-failures:v1 -->";
const failures=new Set(["notified","goal_test_failed","compact_failed","compact_unconfirmed","resume_unconfirmed","deferred","changed","goal_changed","goal_test_changed","paused_owned","inspection_failed","pause_unconfirmed"]);
const text=value=>String(value??"未记录").replace(/&/gu,"&amp;").replace(/</gu,"&lt;").replace(/>/gu,"&gt;").replace(/[\r\n]+/gu," / ").replace(/([\\\x60*_[\]#|])/gu,"\\$1");
function allowedRoot(directory){
 if(directory===path.parse(directory).root||directory===fs.realpathSync(os.homedir()))throw new Error("project_root_not_specific");
 return directory;
}
function resolveProjectRoot(cwd){
 if(typeof cwd!=="string"||!path.isAbsolute(cwd))throw new Error("project_directory_unavailable");
 const directory=allowedRoot(fs.realpathSync(cwd));
 if(!fs.statSync(directory).isDirectory())throw new Error("project_directory_unavailable");
 for(let current=directory;;current=path.dirname(current)){
  let marker;try{marker=fs.lstatSync(path.join(current,".git"));}catch(error){if(error.code!=="ENOENT")throw error;}
  if(marker){if(!marker.isDirectory()&&!marker.isFile())throw new Error("project_git_marker_not_regular");return allowedRoot(current);}
  if(path.dirname(current)===current)break;
 }
 return directory;
}
const {messages,languages}=require('./i18n.cjs');
const recordFields=['chat','chatId','goalId','model','phase','reason','reasonCode','answers','attempt','interruption','testChat','next','type','turn','turnState'];
const labels=new Map();
for(const language of languages.slice(1)){
 const words=messages(language);
 for(const key of recordFields)labels.set(words[key],key);
}
function reasonOf(state,words=messages('zh-CN')){
 const code=["goal_changed","goal_test_changed","changed"].includes(state.status)?state.status:state.status==="goal_test_failed"?(state.goalTest?.reason||state.reason||state.status):state.reason||state.status;
 return {code,description:words['reason.'+code]||code};
}
function eventTime(heading){
 const match=/^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2})(?:（北京时间）|（北京時間）| \(UTC\+08:00\))$/u.exec(heading||'');
 if(!match)return null;const value=Date.parse(match[1]+'T'+match[2]+'+08:00');return Number.isFinite(value)?value:null;
}
function completeEntries(previous){
 const source=previous.replace(/^\uFEFF/u,'');
 const pattern=/^## ([^\r\n]+)\r?\n[\s\S]*?<!-- compact-on-trigger-event:([a-f0-9]{64}) -->(?:\r?\n|$)/gmu;
 const entries=[],unknown=[];let match,first=null,cursor=0;
 while((match=pattern.exec(source))){
  if(first===null)first=match.index;
  else if(source.slice(cursor,match.index).trim())unknown.push(source.slice(cursor,match.index));
  entries.push({raw:match[0],marker:match[2],time:eventTime(match[1]),order:entries.length});cursor=pattern.lastIndex;
 }
 if(first===null)return {entries:[],unknown:[source],header:source};
 if(source.slice(cursor).trim())unknown.push(source.slice(cursor));
 return {entries,unknown,header:source.slice(0,first)};
}
function writeOwnedFile(file,content){
 const temp=file+"."+process.pid+"."+require("node:crypto").randomUUID()+".tmp";
 try{const fd=fs.openSync(temp,"wx",0o600);try{fs.writeFileSync(fd,content,"utf8");fs.fsyncSync(fd);}finally{fs.closeSync(fd);}fs.renameSync(temp,file);}finally{try{fs.unlinkSync(temp);}catch{}}
}
function acquireRecordLock(file){
 const waitBuffer=new Int32Array(new SharedArrayBuffer(4));
 for(let attempt=0;attempt<300;attempt++){
  const release=acquireLock(file);
  if(release)return release;
  Atomics.wait(waitBuffer,0,0,10);
 }
 return null;
}
function readProjectFailures(projectDirectory){
 const root=resolveProjectRoot(projectDirectory),file=path.join(root,recordName);let stat;
 try{stat=fs.lstatSync(file);}catch(error){if(error.code==='ENOENT')return {root,file,entries:[]};throw error;}
 if(!stat.isFile()||stat.isSymbolicLink()||stat.nlink!==1)throw new Error('project_record_not_regular');
 const source=fs.readFileSync(file,'utf8');if(source&&source.replace(/^\uFEFF/u,'').split(/\r?\n/u,1)[0]!==owner)throw new Error('project_record_not_owned');
 const parsed=completeEntries(source),entries=parsed.entries.map(entry=>{const heading=/^## ([^\r\n]+)\r?\n/u.exec(entry.raw)?.[1]||'未记录',fields={};for(const line of entry.raw.split(/\r?\n/u)){const match=/^- (.+?)(?:：|: )(.*)$/u.exec(line);if(match)fields[match[1]]=match[2];}return {timestamp:entry.time,timestampText:heading,fields};}).sort((a,b)=>(b.timestamp??-Infinity)-(a.timestamp??-Infinity));
 return {root,file,entries,fieldKeys:Object.fromEntries(labels)};
}
function recordProjectFailure(state,thread,language='zh-CN'){
 const words=messages(language);
 const connectivityFailure=state.flow==='connectivity'&&state.status==='waiting_retry'&&['connectivity_failed','connectivity_timeout'].includes(state.reason);
 if((!failures.has(state.status)&&!connectivityFailure)||!state.goalBefore?.goalId)return null;
 if(!thread||thread.id!==state.id)throw new Error("project_source_mismatch");
 if(thread.hostId&&thread.hostId!=="local")throw new Error("project_host_not_local");
 const root=resolveProjectRoot(thread.cwd);
 if(state.sourceCwd&&resolveProjectRoot(state.sourceCwd)!==root)throw new Error("project_directory_changed");
 const file=path.join(root,recordName),reason=reasonOf(state,words),view=describe(state,language),result=state.goalTest||state.test;
 const key=hash(JSON.stringify([state.id,state.interruptionId,state.goalBefore.goalId,state.status,reason.code,result?.threadId,state.goalTestAttempt,state.compactionTurnId,result?.cleanupError,...(state.status==='notified'?[state.exceptionPolicyFingerprint]:[]),...(state.flow==='connectivity'?[state.roundIndex,state.policyAttemptIndex]:[])]));
 const marker="<!-- compact-on-trigger-event:"+key+" -->";
 const release=acquireRecordLock(path.join(root,".compact-on-trigger-goal-failure.lock"));if(!release)throw new Error("project_record_busy");
 try{
  let before;try{before=fs.lstatSync(file);}catch(error){if(error.code!=="ENOENT")throw error;}
  if(before&&(!before.isFile()||before.isSymbolicLink()||before.nlink!==1))throw new Error("project_record_not_regular");
  const previous=before?fs.readFileSync(file,"utf8"):"";
  if(previous&&previous.replace(/^\uFEFF/u,"").split(/\r?\n/u,1)[0]!==owner)throw new Error("project_record_not_owned");
  if(previous.includes(marker))return {file,appended:false};
  const newline=previous.includes("\r\n")?"\r\n":"\n",time=new Intl.DateTimeFormat("sv-SE",{timeZone:"Asia/Shanghai",year:"numeric",month:"2-digit",day:"2-digit",hour:"2-digit",minute:"2-digit",second:"2-digit",hour12:false}).format(new Date(state.updatedAt));
  const followup=state.flow==='connectivity'||state.reason==='pending_source_turn_changed'||state.status==='notified'?view.retry:state.cached?words.cached:state.status==="goal_test_failed"?view.retry:["deferred","compact_failed"].includes(state.status)?words.later:words.hold;
  const fields=[[words.chat,state.sourceTitle||state.id],[words.chatId,state.id],[words.goalId,state.goalBefore.goalId],[words.model,[state.sourceModel||result?.model,state.sourceEffort||result?.reasoningEffort].filter(Boolean).join(" / ")||null],[words.phase,view.label],[words.reason,reason.description],[words.reasonCode,reason.code],[words.answers,(result?.answer??words.noAnswer)+" / "+(state.goalTestExpectedAnswer??words.missing)],[words.attempt,state.goalTestAttempt],[words.interruption,state.interruptionId],[words.testChat,result?.threadId],[words.next,followup]];
  if(view.exceptionLabel)fields.push([words.type,view.exceptionLabel]);
  if(state.currentTurnId)fields.push([words.turn,state.currentTurnId],[words.turnState,state.currentTurnStatus]);
  const newEntry="## "+time+words.zone+newline+newline+fields.map(([label,value])=>"- "+label+words.separator+text(value??words.missing)).join(newline)+newline+newline+marker+newline+newline;
  const parsed=completeEntries(previous);
  let content;
  if(!previous)content=owner+newline+"# "+words.recordTitle+newline+newline+words.recordHelp+newline+newline+newEntry;
  else if(!parsed.entries.length)content=previous+(previous.endsWith(newline+newline)?"":newline+newline)+newEntry;
  else {const sorted=[...parsed.entries,{raw:newEntry,time:eventTime(time+words.zone),order:parsed.entries.length}].sort((a,b)=>(b.time??-Infinity)-(a.time??-Infinity)||a.order-b.order);const unknown=parsed.unknown.filter(value=>value.trim()),bom=previous.startsWith("\uFEFF")?"\uFEFF":"";content=bom+parsed.header.trimEnd()+newline+newline+sorted.map(value=>value.raw.trimEnd()).join(newline+newline)+(unknown.length?newline+newline+unknown.map(value=>value.trimEnd()).join(newline+newline):"")+newline+newline;}
  if(fs.realpathSync(root)!==root)throw new Error("project_record_changed");
  let current;try{current=fs.lstatSync(file);}catch(error){if(error.code!=='ENOENT')throw error;}
  if(before){if(!current||!current.isFile()||current.isSymbolicLink()||current.nlink!==1||current.dev!==before.dev||current.ino!==before.ino||current.size!==before.size)throw new Error('project_record_changed');}
  else if(current)throw new Error('project_record_changed');
  writeOwnedFile(file,content);return {file,appended:true};
 }finally{release();}
}
module.exports={recordProjectFailure,readProjectFailures,resolveProjectRoot,recordName,acquireRecordLock};
