const {spawn}=require('node:child_process'),path=require('node:path');
const {startControlServer}=require('./control-server.cjs'),{openProxy}=require('./control-client.cjs'),{bridgeJsonLines}=require('./control-bridge.cjs');
const {registerControlOwner}=require('./control-owner.cjs');
function isDesktopServer(args){
 let index=0;
 while(index<args.length){
  const arg=args[index];
  if(['-c','--config','--enable','--disable'].includes(arg)){if(index+1>=args.length)return false;index+=2;}
  else if(/^(--config|--enable|--disable)=/.test(arg)||arg.startsWith('-c')&&arg.length>2)index++;
  else break;
 }
 if(args[index]!=='app-server')return false;
 const tail=args.slice(index+1);
 if(tail[0]&&!tail[0].startsWith('-'))return false;
 return !tail.some(arg=>arg==='-h'||/^--(help|version|stdio|listen(?:=.*)?|print-startup-config|startup(?:-.*)?)$/.test(arg));
}
function delegateNative({executable,args,env,input,output,error,spawnImpl=spawn}){
 return new Promise((resolve,reject)=>{
  const child=spawnImpl(executable,args,{env,windowsHide:true,stdio:[input.fd,output.fd,error.fd]});
  child.once('error',reject);child.once('close',code=>resolve(code??1));
 });
}
async function runGateway(options,{startServer=startControlServer,register=registerControlOwner,open=openProxy,bridge=bridgeJsonLines,delegate=delegateNative}={}){
 if(!isDesktopServer(options.args))return {mode:'native',exitCode:await delegate(options)};
 let server,transport,failure;
 try{
  server=await startServer({executable:options.executable,args:options.args,env:options.env,timeoutMs:options.timeoutMs});
  await register(server,{home:options.env.CODEX_HOME||path.join(options.env.USERPROFILE,'.codex'),timeoutMs:options.timeoutMs});
  transport=await open({executable:options.executable,socketPath:server.socketPath,timeoutMs:options.timeoutMs});
  await bridge({input:options.input,output:options.output,transport});
 }catch(error){failure=error;}
 for(const resource of [transport,server]){
  try{await resource?.close();}
  catch(error){
   if(failure)failure.cleanupReason??=error.message;else failure=error;
   failure.controlPid=server?.pid;failure.controlDirectory=server?.directory;
  }
 }
 if(failure)throw failure;
 return {mode:'gateway',exitCode:0};
}
module.exports={isDesktopServer,delegateNative,runGateway};
