// Owns one isolated packaged Desktop and its launcher Job for native action probes.
const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict');
const {spawn,execFileSync}=require('node:child_process');
const {inspectOwner,isControlDirectory}=require('../../lib/control-owner.cjs');
const {readyGateway,waitDesktopReady,auditRows,watchOwner}=require('../research/desktop-readiness.cjs');

async function startDesktop({root,home,env,executable,evidence,timeoutMs}){
 const repo=path.resolve(__dirname,'../..'),buildScript=path.join(repo,'scripts/build-control-launcher.ps1');
 const build=directory=>JSON.parse(execFileSync('powershell.exe',['-NoProfile','-ExecutionPolicy','Bypass','-File',buildScript,'-OutputDirectory',path.join(root,directory),'-NodePath',process.execPath,'-NativePath',executable,'-StartupTimeoutMs',String(timeoutMs)],{windowsHide:true,encoding:'utf8',timeout:30000}));
 const inner=build('desktop-entry'),outer=build('desktop-job');
 for(const [launcher,fixture] of [[inner,'gateway-audit.cjs'],[outer,'desktop-probe.cjs']]){
  const settings=JSON.parse(fs.readFileSync(launcher.configuration,'utf8'));
  settings.gatewayPath=path.join(__dirname,fixture);fs.writeFileSync(launcher.configuration,JSON.stringify(settings));
 }
 const settings={...env,TEMP:root,TMP:root,CODEX_CLI_PATH:inner.executable,CODEX_ELECTRON_USER_DATA_PATH:path.join(root,'ui')};
 const desktop=path.resolve(path.dirname(executable),'../ChatGPT.exe');
 const child=spawn(outer.executable,[desktop,'--user-data-dir='+settings.CODEX_ELECTRON_USER_DATA_PATH],{env:settings,cwd:root,windowsHide:true,stdio:['pipe','pipe','pipe']});
 child.stdout.resume();child.stderr.resume();
 const closed=new Promise((resolve,reject)=>{child.once('error',reject);child.once('close',resolve);});
 let watcher,closing;
 const close=()=>closing??=(async()=>{
  await watcher?.close();
  child.stdin.end();
  let timer;
  try{assert.equal(await Promise.race([closed,new Promise((_,reject)=>timer=setTimeout(()=>reject(new Error('probe_desktop_job_shutdown_timeout')),30000))]),0);}
  catch(error){child.kill();await closed;throw error;}
  finally{clearTimeout(timer);}
  evidence.desktopAudit=auditRows(home);
  const removed=[];
  for(const name of fs.readdirSync(root).filter(isControlDirectory)){
   const directory=path.join(root,name),marker=path.join(directory,'owner.json');
   assert.equal(fs.lstatSync(directory).isSymbolicLink(),false);
   assert.equal(path.dirname(fs.realpathSync(directory)),fs.realpathSync(root));
   const saved=JSON.parse(fs.readFileSync(marker,'utf8'));
   if(saved.control){
    assert.equal(saved.control.home,home);
    assert.equal(saved.pid,saved.control.gateway.pid);
    for(const expected of [saved.control.server,saved.control.gateway]){
     const actual=await inspectOwner(expected.pid,undefined,timeoutMs);
     const current=actual.chain?.[0];
     assert.ok(!current||current.createdAt!==expected.createdAt||current.parentPid!==expected.parentPid||current.executable?.toLowerCase()!==expected.executable.toLowerCase(),'original diagnostic owner process is still present');
    }
   }else{
    assert.match(saved.nonce,/^[0-9a-f-]{36}$/i);
    assert.equal((await inspectOwner(saved.pid,undefined,timeoutMs)).chain.length,0,'unregistered diagnostic gateway must be stopped');
   }
   assert.ok(fs.readdirSync(directory).every(entry=>['owner.json','server.sock'].includes(entry)));
   fs.rmSync(directory,{recursive:true});removed.push(name);
  }
  evidence.desktopCleanup={controlDirectoriesRemoved:removed,ownerProcessesAbsent:true};
  evidence.desktopProcessesStopped=true;
 })();
 try{
  const deadline=Date.now()+180000;
  evidence.desktopOwnerRetries=[];
  while(Date.now()<deadline){
   const gatewayPid=await waitDesktopReady(home,deadline-Date.now());
   try{
    const directories=fs.readdirSync(root).filter(isControlDirectory).map(name=>path.join(root,name)).filter(directory=>{
     try{const saved=JSON.parse(fs.readFileSync(path.join(directory,'owner.json'),'utf8'));return saved.control?.home===home&&saved.control.gateway.pid===gatewayPid;}catch{return false;}
    });
    assert.equal(directories.length,1,'isolated Desktop must have exactly one ready owner');
    const directory=directories[0],saved=JSON.parse(fs.readFileSync(path.join(directory,'owner.json'),'utf8'));
    const launched=JSON.parse(fs.readFileSync(path.join(home,'desktop-launched.json'),'utf8'));
    const actual=await inspectOwner(saved.control.server.pid,directory,timeoutMs);
    evidence.desktopOwnerCheck={checkedAt:new Date().toISOString(),expectedServer:saved.control.server,expectedGateway:saved.control.gateway,actual};
    assert.equal(actual.directoryPrivate,true);
    for(const expected of [saved.control.server,saved.control.gateway])assert.deepEqual(actual.chain.find(item=>item.pid===expected.pid),expected);
    assert.ok(actual.chain.some(item=>item.pid===child.pid),'native owner must belong to the diagnostic Job');
    assert.ok(actual.chain.some(item=>item.pid===launched.pid&&item.executable.toLowerCase()===desktop.toLowerCase()),'native owner must descend from the packaged Desktop');
    evidence.actualDesktopOwnerAttached=true;
    evidence.productionDesktopSwitched=false;
    evidence.desktopOwner={desktopPid:launched.pid,jobPid:child.pid,gatewayPid,serverPid:saved.control.server.pid,directory,chain:actual.chain};
    watcher=await watchOwner(saved.control.server,timeoutMs);
    if(readyGateway(auditRows(home))!==gatewayPid){await watcher.close();watcher=undefined;continue;}
    return {pid:saved.control.server.pid,executable,socketPath:path.join(directory,'server.sock'),directory,close};
   }catch(error){
    await watcher?.close();watcher=undefined;
    evidence.desktopOwnerRetries.push({at:new Date().toISOString(),gatewayPid,reason:error.message});
    if(child.exitCode!==null)throw error;
    await new Promise(resolve=>setTimeout(resolve,250));
   }
  }
  throw new Error('desktop_owner_identity_unconfirmed');
 }catch(error){
  evidence.desktopAudit=auditRows(home);
  try{await close();}catch(cleanup){error.cleanupReason=cleanup.message;}
  evidence.desktopFailure={reason:error.message,cleanupReason:error.cleanupReason??null,controllerExitCode:child.exitCode,controllerSignal:child.signalCode};
  throw error;
 }
}
module.exports={startDesktop};
