const fs=require("node:fs");
const {beginDrain,finishDrain,cancelDrain,currentWriterOwner}=require("../lib/writer-state.cjs");
async function main(){const request=JSON.parse(fs.readFileSync(0,"utf8").replace(/^\uFEFF/u,"")),action={begin:beginDrain,finish:finishDrain,cancel:cancelDrain}[request.action];if(!action)throw new Error("writer_invalid_action");const owner=await currentWriterOwner(request.ownerPid);return action(request.dataRoot,{...request,owner});}
main().then(result=>console.log(JSON.stringify({ok:true,...result})),error=>{console.error(error.message);process.exitCode=1;});
