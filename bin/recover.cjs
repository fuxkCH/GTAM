const fs=require("node:fs");
const path=require("node:path");
const {config,createRuntime,dataRoot,log}=require("../lib/runtime.cjs");
const {hookStatus,writeJson}=require("../lib/recovery.cjs");
const {enterWriter,currentWriterOwner}=require("../lib/writer-state.cjs");
const {appendHookRecord,hookErrorCode}=require("../lib/hook-records.cjs");
const {resultPaths,writeResults}=require("../lib/test-results.cjs");
const version=require("../.codex-plugin/plugin.json").version;
async function main() {
  const [mode,id]=process.argv.slice(2);const settings=config();
  let writer,hookRecord;
  try {
  if(process.env.COMPACT_TRIGGER_DRY_RUN!=="1"||!["--stop","--post-model-request"].includes(mode))writer=await enterWriter(dataRoot,{owner:await currentWriterOwner(),version});
  if(mode==="--stop" || mode==="--post-model-request") {
    const input=fs.readFileSync(0,"utf8").replace(/^\uFEFF/,"");if(!input.trim())return;
    const hook=JSON.parse(input);
    const post=mode==="--post-model-request",event=post?"PostModelRequest":"Stop";
    const status=hookStatus(hook,settings,event);
    if(process.env.COMPACT_TRIGGER_DRY_RUN==="1") {writeJson(path.join(dataRoot,"dry-run-result.json"),{status,sessionId:hook.session_id});return;}
    if(post&&hook.status!=="failed")return;
    hookRecord={threadId:hook.session_id,event,status,errorCode:hookErrorCode(hook,event)};
    const received={at:new Date().toISOString(),sessionId:hook.session_id,turnId:hook.turn_id,event,status,...(post?{requestId:hook.request_id,requestStatus:hook.status}:{})};
    if(!post || hook.status==="failed")writeJson(path.join(dataRoot,post?"post-model-request-last.json":"hook-last.json"),received);
    if(post && hook.status==="failed")log({entry:"post_model_request_received",...received});
    if(status!=="matched")return;
    writeJson(path.join(dataRoot,"context.json"),{sessionId:hook.session_id});
    const engine=createRuntime(hook.session_id,settings).engine;
    const result=post?await engine.postModelRequest(hook):await engine.stop(hook);
    hookRecord.status=result.status==='no_match'?'matched_no_action':result.status;
    log({entry:post?"post_model_request":"stop",sessionId:hook.session_id,turnId:hook.turn_id,...result});return result;
  }
  const runtime=createRuntime(undefined,settings);
  if(mode==="--inspect")return await runtime.scan({inspect:true});
  if(mode==="--scan")return await runtime.scan();
  if(mode==="--one")return await runtime.engine.scanOne(id);
  throw new Error("use --stop, --post-model-request, --scan, --inspect, or --one SESSION_ID");
  } catch(error){
    if(hookRecord)hookRecord.status="failed";
    if(writer)log({entry:"worker",status:"failed",reason:error.message});
    throw error;
  }finally {
    try{
      if(hookRecord&&appendHookRecord({...hookRecord,finishedAt:new Date().toISOString()},dataRoot)){
        try{
          if(fs.existsSync(resultPaths(dataRoot,hookRecord.threadId).markdown))writeResults(dataRoot,hookRecord.threadId,{language:settings.settingsUi.language});
        }catch(error){log({entry:"test_results_update",status:"failed",reason:error.message});}
      }
    }
    finally{await writer?.release();}
  }
}
main().then(result=>{if(result)console.log(JSON.stringify(result));},error=>{console.error(error.message);process.exitCode=1;});
