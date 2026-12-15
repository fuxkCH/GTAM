// Candidate entry only. The Desktop production launch chain is not changed here.
const path=require('node:path'),{runGateway}=require('../lib/control-gateway.cjs');
const [executable,timeout,separator,...args]=process.argv.slice(2),timeoutMs=Number(timeout);
if(!executable||!path.isAbsolute(executable)||separator!=='--'||!Number.isSafeInteger(timeoutMs)||timeoutMs<=0){
 process.stderr.write('Usage: control-gateway <absolute-native-cli> <startup-timeout-ms> -- [original-cli-arguments]'+String.fromCharCode(10));process.exitCode=1;
}else{
 runGateway({executable,args,timeoutMs,env:process.env,input:process.stdin,output:process.stdout,error:process.stderr}).then(result=>process.exitCode=result.exitCode,error=>{
  process.stderr.write(JSON.stringify({error:error.message,cleanupReason:error.cleanupReason,controlPid:error.controlPid,controlDirectory:error.controlDirectory})+String.fromCharCode(10));process.exitCode=1;
 });
}
