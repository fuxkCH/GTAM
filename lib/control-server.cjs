const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),{spawn}=require('node:child_process'),{randomBytes,randomUUID}=require('node:crypto');
const {execute}=require('./desktop.cjs');
async function createPrivateDirectory(directory,timeoutMs){
 const result=await execute('powershell.exe',['-NoProfile','-ExecutionPolicy','Bypass','-File',path.join(__dirname,'../windows/private-directory.ps1')],JSON.stringify({path:directory}),timeoutMs);
 if(!result.ok){
  const error=new Error(result.reason);
  if(result.created)try{if(!fs.lstatSync(directory).isSymbolicLink())fs.rmdirSync(directory);}catch(cleanup){error.cleanupReason=cleanup.message;}
  throw error;
 }
 return result;
}
async function startControlServer({executable,args,env,parent=os.tmpdir(),timeoutMs,spawnImpl=spawn,secureDirectory=createPrivateDirectory}){
 const base=fs.realpathSync(parent);
 // AF_UNIX sun_path has 108 bytes including NUL. Use a compact 128-bit ID only when needed.
 const maxSocketBytes=107;
 let directory=path.join(base,'cot-'+randomUUID());
 if(Buffer.byteLength(path.join(directory,'server.sock'))>maxSocketBytes){
  directory=path.join(base,'cot-'+randomBytes(16).toString('base64url'));
 }
 const socketPath=path.join(directory,'server.sock'),marker=path.join(directory,'owner.json'),nonce=randomUUID();
 if(Buffer.byteLength(socketPath)>maxSocketBytes)throw new Error('control_socket_path_too_long');
 let secured=false,marked=false,child,exited=false,closed,closing,directorySecurity;
 const cleanup=()=>{
  if(!secured)return;
  if(fs.lstatSync(directory).isSymbolicLink()||path.dirname(fs.realpathSync(directory))!==base)throw new Error('control_directory_changed');
  if(!marked){fs.rmdirSync(directory);return;}
  const saved=JSON.parse(fs.readFileSync(marker,'utf8'));
  if(saved.pid!==process.pid||saved.nonce!==nonce||fs.readdirSync(directory).some(name=>!['owner.json','server.sock'].includes(name)))throw new Error('control_directory_changed');
  fs.rmSync(directory,{recursive:true,force:true});
 };
 const close=()=>closing??=(async()=>{
  if(child&&!exited){child.kill();let timer;try{await Promise.race([closed,new Promise((_,reject)=>timer=setTimeout(()=>reject(new Error('control_server_exit_unconfirmed')),timeoutMs))]);}finally{clearTimeout(timer);}}
  cleanup();
 })();
 try{
  directorySecurity=await secureDirectory(directory,timeoutMs);secured=true;
  fs.writeFileSync(marker,JSON.stringify({pid:process.pid,nonce}),{flag:'wx'});marked=true;
  child=spawnImpl(executable,[...args,'--listen','unix://'+socketPath],{env:{...env,RUST_LOG:[env.RUST_LOG||'warn','codex_app_server_transport::transport::unix_socket=info'].join(',')},windowsHide:true,stdio:['pipe','pipe','pipe']});
  closed=new Promise(resolve=>child.once('close',()=>{exited=true;resolve();}));child.on('error',()=>{});child.stdout.resume();
  await new Promise((resolve,reject)=>{
   let tail='',timer;
   const done=error=>{clearTimeout(timer);child.off('error',failed);child.off('close',ended);child.stderr.off('data',data);error?reject(error):resolve();};
   const failed=error=>done(error),ended=code=>done(new Error('control_server_startup_exit: '+code+(tail?': '+tail:''))),data=bytes=>{const text=tail+bytes;tail=text.slice(-1024);if(text.includes('app-server control socket listening'))done();};
   child.once('error',failed);child.once('close',ended);child.stderr.on('data',data);timer=setTimeout(()=>done(new Error('control_server_readiness_timeout')),timeoutMs);
  });
  // Drain transport diagnostics without contaminating the Desktop JSON stream.
  child.stderr.resume();
  return {pid:child.pid,directory,socketPath,executable,directorySecurity,close};
 }catch(error){try{await close();}catch(failure){error.cleanupReason=failure.message;error.controlPid=child?.pid;error.controlDirectory=directory;}throw error;}
}
module.exports={createPrivateDirectory,startControlServer};
