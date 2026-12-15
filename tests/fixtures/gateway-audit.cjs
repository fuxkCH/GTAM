// Diagnostic entry: record only RPC method names and lifecycle, never arguments or response bodies.
const fs=require('node:fs'),path=require('node:path'),{Transform}=require('node:stream'),{spawn}=require('node:child_process'),{runGateway}=require('../../lib/control-gateway.cjs'),{startControlServer}=require('../../lib/control-server.cjs'),{bridgeJsonLines}=require('../../lib/control-bridge.cjs');
const [executable,timeout,,...args]=process.argv.slice(2),file=path.join(process.env.CODEX_HOME,'gateway-audit.jsonl');
const record=value=>fs.appendFileSync(file,JSON.stringify({at:new Date().toISOString(),gatewayPid:process.pid,...value})+String.fromCharCode(10));
process.once('exit',code=>record({event:'gateway_process_exit',exitCode:code}));
runGateway({executable,args,timeoutMs:Number(timeout),env:process.env,input:process.stdin,output:process.stdout,error:process.stderr},{startServer:options=>startControlServer({...options,spawnImpl:(...parameters)=>{
 const child=spawn(...parameters);
 record({event:'native_process_started',serverPid:child.pid});
 child.once('exit',(code,signal)=>record({event:'native_process_exit',serverPid:child.pid,exitCode:code,signal}));
 return child;
}}),bridge:async options=>{
 const methods=new Map();
 const tap=handle=>{let tail='';return new Transform({transform(bytes,encoding,callback){tail+=bytes;let index;while((index=tail.indexOf(String.fromCharCode(10)))>=0){const line=tail.slice(0,index);tail=tail.slice(index+1);try{handle(JSON.parse(line));}catch{}}callback(null,bytes);}});};
 const input=tap(message=>{if(typeof message.method==='string'){record({event:'desktop_request',method:message.method});if(message.id!=null)methods.set(message.id,message.method);}});
 const output=tap(message=>{const method=methods.get(message.id);if(method){methods.delete(message.id);record({event:'desktop_response',method,ok:!message.error});}else if(message.method==='windowsSandbox/setupCompleted')record({event:'sandbox_setup_completed',ok:message.params?.success===true});});
 options.input.once('end',()=>record({event:'desktop_input_ended'}));options.transport.socket.once('close',()=>record({event:'backend_closed'}));options.input.pipe(input);output.pipe(options.output);record({event:'bridge_started'});return bridgeJsonLines({...options,input,output});
}}).then(result=>{record({event:'gateway_ended',exitCode:result.exitCode});process.exitCode=result.exitCode;},error=>{record({event:'gateway_failed',reason:error.message.split(':')[0]});process.exitCode=1;});
