const path=require("node:path"),{execFile}=require("node:child_process");
// Match the existing 15 s helper budget; the mutex itself waits at most 1 s.
const helperTimeoutMs=15000,mutexWaitMs=1000;
function operateLeaseFile(file,packet){
 if(process.platform!=="win32")return Promise.reject(new Error("lease_platform_unsupported"));
 return new Promise((resolve,reject)=>{
  const child=execFile("powershell.exe",["-NoProfile","-ExecutionPolicy","Bypass","-File",path.join(__dirname,"../windows/lease-file.ps1")],{windowsHide:true,timeout:helperTimeoutMs,maxBuffer:1024*1024,encoding:"utf8"},(error,out)=>{
   if(error)return reject(Object.assign(new Error("lease_file_operation_failed",{cause:error}),{helperClosed:true}));
   try{const result=JSON.parse(out.replace(/^\uFEFF/u,""));if(typeof result.matched!=="boolean")throw new Error();resolve(result.matched);}catch{reject(new Error("lease_file_invalid_response"));}
  });
  child.stdin.on("error",()=>{});child.stdin.end(JSON.stringify({...packet,file:path.resolve(file),waitMilliseconds:mutexWaitMs}));
 });
}
module.exports={operateLeaseFile};
