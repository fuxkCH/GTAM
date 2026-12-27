const fs=require('node:fs'),path=require('node:path');
const {randomUUID}=require('node:crypto');
const {httpStatus,hash,writeJson,readJson}=require('./recovery.cjs');
const {errorCodeCatalog}=require('./exception-policy.cjs');
const namedCodes=new Set(Object.values(errorCodeCatalog()).flat().filter(code=>typeof code==='string').map(code=>code.toLowerCase()));
namedCodes.add('rate_limit');
const namedCodePattern=/^[A-Za-z][A-Za-z0-9_]{0,79}$/u;

function hookErrorCode(hook,event){
 const error=event==='PostModelRequest'?hook.error:hook.last_assistant_message;
 let encoded;try{encoded=JSON.parse(typeof error==='string'?error:error?.message);}catch{}
 const nested=error?.error??encoded?.error??encoded;
 const text=[typeof error==='string'?error:error?.message,nested?.message].filter(value=>typeof value==='string').join('\n');
 const code=error?.code??error?.errorCode??nested?.code??nested?.errorCode;
 const status=httpStatus(error,nested)||(/^[45]\d\d$/u.test(String(code))?Number(code):undefined);
 const display=[];
 if(status>=400)display.push(String(status));
 if(typeof code==='string'&&namedCodePattern.test(code))display.push(code);
 else{
  const named=[...text.matchAll(/\b[A-Za-z][A-Za-z0-9_]*\b/gu)].find(match=>namedCodes.has(match[0].toLowerCase()));
  if(named)display.push(named[0]);
  else if(/\bstream disconnected before completion\b/iu.test(text))display.push('stream_disconnected');
 }
 return display.length?display.join(' · '):undefined;
}

function appendHookRecord(record,root){
 if(typeof record.threadId!=='string'||!record.threadId.trim())return false;
 if(!['Stop','PostModelRequest'].includes(record.event)||!Number.isFinite(Date.parse(record.finishedAt)))throw new Error('hook_record_invalid');
 const status=typeof record.status==='string'&&/^[a-z_]{1,80}$/u.test(record.status)?record.status:'failed';
 const errorCode=record.errorCode;
 const validCode=typeof errorCode==='string'&&/^(?:[45]\d\d|[A-Za-z][A-Za-z0-9_]{0,79})(?: · [A-Za-z][A-Za-z0-9_]{0,79})?$/u.test(errorCode);
 // Each completion is published atomically in its own file, grouped by source chat.
 const file=path.join(root,'hook-events',hash(record.threadId),randomUUID()+'.json');
 writeJson(file,{threadId:record.threadId,event:record.event,status,finishedAt:record.finishedAt,...(validCode?{errorCode}:{})});
 return true;
}

function readHookRecords(root,threadId){
 const directory=path.join(root,'hook-events');
 let directories;
 try{directories=threadId===undefined?fs.readdirSync(directory,{withFileTypes:true}).filter(entry=>entry.isDirectory()).map(entry=>entry.name):[hash(threadId)];}
 catch(error){if(error.code==='ENOENT')return [];throw error;}
 const records=[];
 for(const name of directories){
  const source=path.join(directory,name);let files;
  try{files=fs.readdirSync(source);}
  catch(error){if(error.code==='ENOENT')continue;throw error;}
  for(const file of files){
   if(!file.endsWith('.json'))continue;
   const record=readJson(path.join(source,file));if(record)records.push(record);
  }
 }
 return records.sort((a,b)=>Date.parse(a.finishedAt)-Date.parse(b.finishedAt));
}

module.exports={appendHookRecord,readHookRecords,hookErrorCode};
