const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {EventEmitter}=require('node:events'),{PassThrough}=require('node:stream');
const {startControlServer}=require('../lib/control-server.cjs');
function fixture(t,behavior='ready'){
 const parent=fs.mkdtempSync(path.join(os.tmpdir(),'cs-'));t.after(()=>fs.rmSync(parent,{recursive:true,force:true}));
 const children=[],secured=[];
 const spawnImpl=(exe,args,options)=>{
  const child=new EventEmitter();Object.assign(child,{stdin:new PassThrough(),stdout:new PassThrough(),stderr:new PassThrough(),pid:100+children.length,exitCode:null,signalCode:null,kills:0,exe,args,options});
  child.kill=()=>{child.kills++;queueMicrotask(()=>{child.signalCode='SIGTERM';child.emit('close',null,'SIGTERM');});return true;};children.push(child);
  queueMicrotask(()=>{if(behavior==='ready')child.stderr.write('app-server control socket listening');if(behavior==='exit'){child.exitCode=2;child.emit('close',2,null);}if(behavior==='error'){child.emit('error',new Error('spawn_failed'));child.exitCode=-1;child.emit('close',-1,null);}});return child;
 };
 return {parent,children,secured,options:{executable:'native-codex.exe',args:['-c','features.code_mode_host=true','app-server','--analytics-default-enabled'],env:{CODEX_HOME:'isolated-home',RUST_LOG:'warn',ORIGINAL:'preserved'},parent,timeoutMs:100,spawnImpl,secureDirectory:async directory=>{secured.push(directory);fs.mkdirSync(directory);}}};
}
test('a private endpoint is prepared before spawning the original native server and its arguments remain intact',async t=>{
 const f=fixture(t),server=await startControlServer(f.options),child=f.children[0];
 assert.equal(child.exe,'native-codex.exe');assert.deepEqual(child.args,[...f.options.args,'--listen','unix://'+server.socketPath]);
 assert.equal(f.secured[0],server.directory);assert.equal(child.options.windowsHide,true);assert.equal(child.options.env.ORIGINAL,'preserved');assert.equal(child.options.env.CODEX_HOME,'isolated-home');
 assert.equal(child.options.env.CODEX_WINDOWS_REGISTERED_CORE,undefined);assert.equal(child.options.env.CODEX_WINDOWS_SANDBOX_PACKAGE_FAMILY,undefined);
 await server.close();assert.equal(child.kills,1);assert.equal(fs.existsSync(server.directory),false);
});
for(const behavior of ['exit','error','silent'])test('failed startup stops only its owned process and removes the private directory: '+behavior,async t=>{
 const f=fixture(t,behavior);await assert.rejects(startControlServer(f.options));assert.deepEqual(fs.readdirSync(f.parent),[]);assert.ok(f.children[0].kills<2);
});
test('a private-directory failure cannot start a native service',async t=>{
 const f=fixture(t);f.options.secureDirectory=async()=>{throw new Error('acl_failed');};
 await assert.rejects(startControlServer(f.options),/acl_failed/);assert.equal(f.children.length,0);assert.deepEqual(fs.readdirSync(f.parent),[]);
});
test('concurrent shutdown stops the service once and preserves unrelated files added to its directory',async t=>{
 const f=fixture(t),server=await startControlServer(f.options);fs.writeFileSync(path.join(server.directory,'keep.txt'),'user-added');
 const results=await Promise.allSettled([server.close(),server.close()]);assert.ok(results.every(x=>x.status==='rejected'&&x.reason.message==='control_directory_changed'));
 assert.equal(f.children[0].kills,1);assert.equal(fs.readFileSync(path.join(server.directory,'keep.txt'),'utf8'),'user-added');
});
test('a service that already exited is not killed again during cleanup',async t=>{
 const f=fixture(t),server=await startControlServer(f.options),child=f.children[0];child.exitCode=0;child.emit('close',0,null);await server.close();assert.equal(child.kills,0);
});
test('unconfirmed service exit never authorizes deleting the control directory',async t=>{
 const f=fixture(t),server=await startControlServer(f.options),child=f.children[0];child.kill=()=>{child.kills++;return false;};
 await assert.rejects(server.close(),/control_server_exit_unconfirmed/);assert.equal(fs.existsSync(server.directory),true);assert.equal(child.kills,1);
});
test('a changed ownership marker prevents cleanup even after the service has stopped',async t=>{
 const f=fixture(t),server=await startControlServer(f.options),marker=path.join(server.directory,'owner.json');fs.writeFileSync(marker,JSON.stringify({pid:0,nonce:'changed'}));
 await assert.rejects(server.close(),/control_directory_changed/);assert.equal(fs.existsSync(marker),true);assert.equal(f.children[0].kills,1);
});
test('a long UTF-8 temp path still supports server registration, Desktop discovery and cleanup',async t=>{
 const {registerControlOwner,findControlOwner}=require('../lib/control-owner.cjs');
 const {verifyDesktop}=require('../scripts/verify-control-desktop.cjs');
 const f=fixture(t);
 const prefix=path.join(fs.realpathSync(f.parent),'设置');
 const parent=prefix+'x'.repeat(Math.max(0,64-Buffer.byteLength(prefix)));
 fs.mkdirSync(parent);
 const executable=path.join(parent,'codex.exe');
 const service=await startControlServer({...f.options,executable,parent});
 try{
  assert.ok(Buffer.byteLength(service.socketPath)<108);
  assert.equal(path.dirname(service.directory),parent);
  const desktop={pid:150,parentPid:1,createdAt:'desktop',executable:path.join(parent,'ChatGPT.exe')};
  const launcher={pid:151,parentPid:desktop.pid,createdAt:'launcher',executable:path.join(parent,'launcher.exe')};
  const gateway={pid:process.pid,parentPid:launcher.pid,createdAt:'gateway',executable:process.execPath};
  const server={pid:service.pid,parentPid:gateway.pid,createdAt:'server',executable};
  const inspect=async pid=>({chain:pid===desktop.pid?[desktop]:[server,gateway,launcher,desktop],directoryPrivate:true});
  const settings={parent,home:parent,desktop,launcherPath:launcher.executable,nativePath:executable,timeoutMs:100};
  await registerControlOwner(service,settings,{inspect});
  const connect=async owner=>{
   assert.equal(owner.socketPath,service.socketPath);
   return {request:async()=>({data:[]}),close:async()=>{}};
  };
  const find=options=>findControlOwner(options,{inspect});
  assert.equal((await verifyDesktop(settings,{inspect,find,connect})).nativeOwnerVerified,true);
 }finally{await service.close();}
 assert.deepEqual(fs.readdirSync(parent),[]);
});
test('an oversized socket path is refused before creating a directory or starting a process',async t=>{
 const f=fixture(t),parent=path.join(f.parent,'测'.repeat(32));
 fs.mkdirSync(parent);
 await assert.rejects(startControlServer({...f.options,parent}),/control_socket_path_too_long/);
 assert.equal(f.secured.length,0);
 assert.equal(f.children.length,0);
});
