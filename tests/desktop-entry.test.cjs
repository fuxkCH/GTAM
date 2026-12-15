const test=require('node:test'),assert=require('node:assert/strict');
const {verifyDesktop}=require('../scripts/verify-control-desktop.cjs');
const desktop={pid:100,parentPid:90,createdAt:'2000-01-01T00:00:00.1234560Z',executable:'C:/Codex/ChatGPT.exe'};
const launcher={pid:200,parentPid:100,createdAt:'launcher-time',executable:'E:/GTAM/entry/control-launcher.exe'};
const gateway={pid:300,parentPid:200,createdAt:'gateway-time',executable:'C:/node.exe'};
const server={pid:400,parentPid:300,createdAt:'server-time',executable:'C:/Codex/resources/codex.exe'};
const owner={serverPid:400,gatewayPid:300,nonce:'owner',directory:'E:/temp/cot-owner',socketPath:'E:/temp/cot-owner/server.sock',executable:server.executable};
const settings={desktop,launcherPath:launcher.executable,nativePath:server.executable,home:'E:/home',timeoutMs:15000};
function fixture(){
 const calls=[];
 const deps={
  markers:()=>[{control:{home:settings.home,server,gateway}}],
  inspect:async pid=>({chain:pid===desktop.pid?[desktop]:[server,gateway,launcher,desktop]}),
  find:async()=>owner,
  connect:async()=>({request:async(method,params)=>{calls.push({method,params});return {data:['existing-thread'],nextCursor:null};},close:async()=>{calls.push('closed');}})
 };
 return {deps,calls};
}
test('Desktop startup requires a verified native owner and uses only a read-only RPC',async()=>{
 const {deps,calls}=fixture();
 const result=await verifyDesktop(settings,deps);
 assert.deepEqual(result,{desktop,owner,nativeOwnerVerified:true});
 assert.deepEqual(calls,[{method:'thread/loaded/list',params:{}},'closed']);
});
test('a live Desktop PID without an owner cannot report connected',async()=>{
 const {deps,calls}=fixture();deps.markers=()=>[];
 await assert.rejects(verifyDesktop(settings,deps),/control_owner_unavailable/);
 assert.deepEqual(calls,[]);
});
test('Desktop PID reuse and a different WMI creation time are rejected before connecting',async()=>{
 const {deps,calls}=fixture();deps.inspect=async()=>({chain:[{...desktop,createdAt:'2000-01-01T00:00:00.1234565Z'}]});
 await assert.rejects(verifyDesktop(settings,deps),/desktop_entry_identity_changed/);
 assert.deepEqual(calls,[]);
});
test('an owner belonging to another Desktop cannot authorize this startup',async()=>{
 const {deps,calls}=fixture();deps.inspect=async pid=>({chain:pid===desktop.pid?[desktop]:[server,gateway,launcher,{...desktop,pid:101}]});
 await assert.rejects(verifyDesktop(settings,deps),/control_owner_unavailable/);
 assert.deepEqual(calls,[]);
});
test('the launcher path and original native executable must match the frozen entry',async()=>{
 for(const changed of [{...launcher,executable:'E:/other/control-launcher.exe'},{...server,executable:'C:/other/codex.exe'}]){
  const {deps,calls}=fixture();deps.inspect=async pid=>({chain:pid===desktop.pid?[desktop]:[changed.pid===server.pid?changed:server,gateway,changed.pid===launcher.pid?changed:launcher,desktop]});
  await assert.rejects(verifyDesktop(settings,deps),/control_owner_unavailable/);assert.deepEqual(calls,[]);
 }
});
test('ambiguous native owners are rejected',async()=>{
 const {deps,calls}=fixture();deps.markers=()=>[{control:{home:settings.home,server,gateway}},{control:{home:settings.home,server:{...server,pid:401},gateway}}];
 deps.inspect=async pid=>({chain:pid===desktop.pid?[desktop]:[{...server,pid},gateway,launcher,desktop]});
 deps.find=async options=>({...owner,serverPid:options.pid});
 await assert.rejects(verifyDesktop(settings,deps),/control_owner_not_unique/);assert.deepEqual(calls,[]);
});
test('an RPC refusal closes its diagnostic connection and cannot report startup success',async()=>{
 const {deps,calls}=fixture();deps.connect=async()=>({request:async()=>{throw Error('rpc-unavailable');},close:async()=>calls.push('closed')});
 await assert.rejects(verifyDesktop(settings,deps),/rpc-unavailable/);assert.deepEqual(calls,['closed']);
});
test('owner changes during the read-only probe are rejected',async()=>{
 const {deps}=fixture();let finds=0;deps.find=async()=>++finds===1?owner:{...owner,nonce:'replaced'};
 await assert.rejects(verifyDesktop(settings,deps),/desktop_entry_owner_changed/);
});

test('the native owner may descend through the Desktop utility process',async()=>{
 const {deps}=fixture(),utility={pid:150,parentPid:100,createdAt:'utility-time',executable:desktop.executable};
 deps.inspect=async pid=>({chain:pid===desktop.pid?[desktop]:[server,gateway,{...launcher,parentPid:utility.pid},utility,desktop]});
 assert.equal((await verifyDesktop(settings,deps)).nativeOwnerVerified,true);
});

const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),{spawn,spawnSync}=require('node:child_process');
test('the PowerShell entry validates the existing profile without launching or changing it',t=>{
 const parent=fs.realpathSync(os.tmpdir()),root=fs.mkdtempSync(path.join(parent,'gtam-desktop-entry-'));
 t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 const entry=path.join(root,'entry'),profile=path.join(root,'existing profile');fs.mkdirSync(entry);fs.mkdirSync(profile);
 const state=Buffer.from('existing-user-state');fs.writeFileSync(path.join(profile,'Local State'),state);
 const executable=process.env.GTAM_TEST_DESKTOP_EXECUTABLE||'C:/unavailable/ChatGPT.exe';
 const config={gatewayPath:path.resolve(__dirname,'../bin/control-gateway.cjs'),nativePath:path.join(path.dirname(executable),'resources','codex.exe'),nodePath:process.execPath,startupTimeoutMs:15000};
 fs.writeFileSync(path.join(entry,'control-launcher.json'),JSON.stringify(config));
 for(const name of ['control-launcher.exe','verify-control-desktop.cjs'])fs.writeFileSync(path.join(entry,name),'fixture');
 const script=path.resolve(__dirname,'../scripts/start-control-desktop.ps1');
 const result=spawnSync('powershell.exe',['-NoProfile','-ExecutionPolicy','Bypass','-File',script,'-EntryDirectory',entry,'-UserDataPath',profile,'-ValidateOnly'],{encoding:'utf8',windowsHide:true});
 assert.equal(result.status,0,result.stderr);const packet=JSON.parse(result.stdout.replace(/^\uFEFF/u,''));
 assert.equal(packet.valid,true);assert.equal(packet.action,'validation_only');assert.equal(packet.userDataPath,profile);
 assert.deepEqual(fs.readFileSync(path.join(profile,'Local State')),state);assert.equal(fs.existsSync(path.join(entry,'last-start.json')),false);
 if(process.env.GTAM_TEST_DESKTOP_EXECUTABLE){
  const running=spawnSync('powershell.exe',['-NoProfile','-ExecutionPolicy','Bypass','-File',script,'-EntryDirectory',entry,'-UserDataPath',profile],{encoding:'utf8',windowsHide:true});
  assert.notEqual(running.status,0);assert.equal(fs.existsSync(path.join(entry,'last-start.json')),false);assert.deepEqual(fs.readFileSync(path.join(profile,'Local State')),state);
 }
 fs.unlinkSync(path.join(profile,'Local State'));
 const refused=spawnSync('powershell.exe',['-NoProfile','-ExecutionPolicy','Bypass','-File',script,'-EntryDirectory',entry,'-UserDataPath',profile,'-ValidateOnly'],{encoding:'utf8',windowsHide:true});
 assert.notEqual(refused.status,0);assert.equal(fs.existsSync(path.join(entry,'last-start.json')),false);
});

test('the real Windows startup entry verifies a native gateway without opening a desktop window',{skip:!process.env.GTAM_ENTRY_TEST_NATIVE,timeout:120000},async t=>{
 const {inspectOwner}=require('../lib/control-owner.cjs');
 const parent=fs.realpathSync(os.tmpdir()),root=fs.mkdtempSync(path.join(parent,'gtam-desktop-entry-native-'));
 const entry=path.join(root,'entry'),profile=path.join(root,'existing profile'),user=path.join(root,'Windows 11'),home=path.join(user,'.codex');
 for(const dir of [entry,profile,home])fs.mkdirSync(dir,{recursive:true});
 fs.writeFileSync(path.join(profile,'Local State'),'existing-profile');fs.writeFileSync(path.join(home,'config.toml'),'[features]\nhooks=false\n');
 const compiler=path.join(process.env.SystemRoot,'Microsoft.NET/Framework64/v4.0.30319/csc.exe'),desktop=path.join(root,'ChatGPT.exe');
 const compile=spawnSync(compiler,['/nologo','/target:winexe','/reference:System.Web.Extensions.dll','/out:'+desktop,path.join(__dirname,'fixtures/desktop-entry.cs')],{encoding:'utf8',windowsHide:true});
 assert.equal(compile.status,0,compile.stdout+compile.stderr);
 fs.copyFileSync(path.resolve(__dirname,'../scripts/verify-control-desktop.cjs'),path.join(entry,'verify-control-desktop.cjs'));
 // The executable path determines the Desktop path while the gateway invokes the unchanged installed native CLI.
 const native=path.join(root,'resources','codex.exe');fs.mkdirSync(path.dirname(native));fs.copyFileSync(process.env.GTAM_ENTRY_TEST_NATIVE,native);
 if(process.env.GTAM_ENTRY_TEST_LAUNCHER){
  fs.copyFileSync(process.env.GTAM_ENTRY_TEST_LAUNCHER,path.join(entry,'control-launcher.exe'));
  const gatewayPath=process.env.GTAM_ENTRY_TEST_GATEWAY||path.resolve(__dirname,'../bin/control-gateway.cjs');
  fs.writeFileSync(path.join(entry,'control-launcher.json'),JSON.stringify({nodePath:process.execPath,gatewayPath,nativePath:native,startupTimeoutMs:15000}));
 }else{
  const build=spawnSync('powershell.exe',['-NoProfile','-ExecutionPolicy','Bypass','-File',path.resolve(__dirname,'../scripts/build-control-launcher.ps1'),'-OutputDirectory',entry,'-NodePath',process.execPath,'-NativePath',process.env.GTAM_ENTRY_TEST_NATIVE],{encoding:'utf8',windowsHide:true});
  assert.equal(build.status,0,build.stderr);
  const configuration=JSON.parse(fs.readFileSync(path.join(entry,'control-launcher.json'),'utf8').replace(/^\uFEFF/u,''));configuration.nativePath=native;fs.writeFileSync(path.join(entry,'control-launcher.json'),JSON.stringify(configuration));
 }
 let identity;
 t.after(async()=>{
  const receiptFile=path.join(entry,'last-start.json');if(!identity&&fs.existsSync(receiptFile))identity=JSON.parse(fs.readFileSync(receiptFile,'utf8').replace(/^\uFEFF/u,'')).desktop;
  fs.writeFileSync(path.join(root,'stop-desktop'),'stop');
  for(let attempt=0;identity&&attempt<50;attempt++){
   const current=(await inspectOwner(identity.pid,undefined,10000)).chain?.[0];
   if(!current)break;assert.deepEqual(current,identity);await new Promise(resolve=>setTimeout(resolve,100));
  }
  if(identity)assert.equal((await inspectOwner(identity.pid,undefined,10000)).chain?.[0],undefined);
  fs.rmSync(root,{recursive:true,force:true});
 });
 const run=spawn('powershell.exe',['-NoProfile','-ExecutionPolicy','Bypass','-File',path.resolve(__dirname,'../scripts/start-control-desktop.ps1'),'-EntryDirectory',entry,'-UserDataPath',profile],{windowsHide:true,stdio:['ignore','pipe','pipe'],env:{...process.env,GTAM_ENTRY_TEST_ROOT:root,GTAM_ENTRY_TEST_DELAY_MS:'17000',USERPROFILE:user,LOCALAPPDATA:path.join(root,'local'),PSModuleAnalysisCachePath:path.join(root,'ModuleAnalysisCache'),GTAM_ENTRY_PLUGIN_ROOT:path.resolve(__dirname,'..')}});
 const errors=[],output=[];run.stdout.on('data',value=>output.push(String(value)));run.stderr.on('data',value=>errors.push(String(value)));
 const streamsClosed=new Promise(resolve=>run.once('close',()=>resolve(true)));
 let timer,exitCode,closed;
 try{
  exitCode=await new Promise((resolve,reject)=>{timer=setTimeout(()=>{run.kill();reject(Error('desktop_entry_test_timeout'));},90000);run.once('error',reject);run.once('exit',resolve);});
  clearTimeout(timer);
  closed=await Promise.race([streamsClosed,new Promise(resolve=>{timer=setTimeout(()=>resolve(false),2000);})]);
 }finally{clearTimeout(timer);run.stderr.destroy();run.stdout.destroy();}
 const receipt=JSON.parse(fs.readFileSync(path.join(entry,'last-start.json'),'utf8').replace(/^\uFEFF/u,''));identity=receipt.desktop;
 assert.equal(exitCode,0,errors.join(''));assert.equal(receipt.started,true);assert.equal(receipt.nativeOwnerVerified,true);
 assert.doesNotMatch(output.join('')+errors.join(''),/desktop-stdout|desktop-stderr/);
 assert.equal(closed,true,'Desktop retained the installer output pipes');
 const selected=JSON.parse(fs.readFileSync(path.join(root,'desktop-environment.json'),'utf8'));
 assert.deepEqual(selected.args,['--user-data-dir='+profile]);assert.equal(selected.profile,profile);assert.equal(selected.launcher,path.join(entry,'control-launcher.exe'));assert.equal(selected.nodeRuntime,process.execPath);
 assert.equal(receipt.agentHandoff,'pending_original_chat_mcp');assert.equal(fs.readFileSync(path.join(profile,'Local State'),'utf8'),'existing-profile');
});
