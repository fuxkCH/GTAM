const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),os=require('node:os'),{randomUUID}=require('node:crypto');
const {registerControlOwner,findControlOwner,createControlHandoff,findStandaloneControlOwner}=require('../lib/control-owner.cjs');
function fixture(t){
 const parent=fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()),'compact-owner-tests-')),home=path.join(parent,'home'),directory=path.join(parent,'cot-'+randomUUID());fs.mkdirSync(home);fs.mkdirSync(directory);t.after(()=>fs.rmSync(parent,{recursive:true,force:true}));
 const marker=path.join(directory,'owner.json'),original={pid:process.pid,nonce:randomUUID()};fs.writeFileSync(marker,JSON.stringify(original));
 const gateway={pid:process.pid,parentPid:800,createdAt:'2026-12-01T01:00:00.0000000Z',executable:process.execPath},server={pid:900,parentPid:process.pid,createdAt:'2026-12-01T01:00:01.0000000Z',executable:path.join(parent,'native.exe')},worker={pid:901,parentPid:900,createdAt:'2026-12-01T01:00:02.0000000Z',executable:process.execPath};
 const state={chain:[server,gateway],directoryPrivate:true},inspect=async(pid,requested)=>({ok:true,chain:structuredClone(state.chain),directoryPrivate:requested?state.directoryPrivate:undefined});
 return {parent,home,directory,marker,original,gateway,server,worker,state,inspect,service:{pid:server.pid,executable:server.executable,directory,socketPath:path.join(directory,'server.sock')},settings:{home,timeoutMs:1000,parent,pid:worker.pid}};
}
test('owner registration binds the existing nonce, exact native process, gateway creation and canonical home',async t=>{
 const f=fixture(t);await registerControlOwner(f.service,f.settings,{inspect:f.inspect});const saved=JSON.parse(fs.readFileSync(f.marker));assert.equal(saved.pid,process.pid);assert.equal(saved.nonce,f.original.nonce);assert.deepEqual(saved.control,{format:1,home:fs.realpathSync(f.home),server:f.server,gateway:f.gateway});
});
test('a plugin worker can only discover the service in its actual ancestor chain',async t=>{
 const f=fixture(t);await registerControlOwner(f.service,f.settings,{inspect:f.inspect});f.state.chain=[f.worker,f.server,f.gateway];const found=await findControlOwner(f.settings,{inspect:f.inspect});assert.equal(found.socketPath,f.service.socketPath);assert.equal(found.executable,f.server.executable);assert.equal(found.serverPid,f.server.pid);
 f.state.chain=[{...f.worker,parentPid:800}];await assert.rejects(findControlOwner(f.settings,{inspect:f.inspect}),/control_owner_unavailable/);
});
test('a record with the right PID but a reused native process or gateway is rejected',async t=>{
 const f=fixture(t);await registerControlOwner(f.service,f.settings,{inspect:f.inspect});
 for(const target of ['server','gateway']){f.state.chain=[f.worker,structuredClone(f.server),structuredClone(f.gateway)];f.state.chain[target==='server'?1:2].createdAt='2026-12-02T01:00:00.0000000Z';await assert.rejects(findControlOwner(f.settings,{inspect:f.inspect}),/control_owner_unavailable/);}
});
test('another CODEX_HOME cannot borrow a socket even when the process ancestry matches',async t=>{
 const f=fixture(t);await registerControlOwner(f.service,f.settings,{inspect:f.inspect});f.state.chain=[f.worker,f.server,f.gateway];const other=path.join(f.parent,'other-home');fs.mkdirSync(other);await assert.rejects(findControlOwner({...f.settings,home:other},{inspect:f.inspect}),/control_owner_unavailable/);
});
test('changed native executable or parent relationship cannot pass owner discovery',async t=>{
 const f=fixture(t);await registerControlOwner(f.service,f.settings,{inspect:f.inspect});
 for(const change of [{executable:process.execPath},{parentPid:800}]){f.state.chain=[f.worker,{...f.server,...change},f.gateway];await assert.rejects(findControlOwner(f.settings,{inspect:f.inspect}),/control_owner_unavailable/);}
});
test('a public directory is never registered or accepted after its ACL changes',async t=>{
 const f=fixture(t);f.state.directoryPrivate=false;await assert.rejects(registerControlOwner(f.service,f.settings,{inspect:f.inspect}),/control_owner_directory_not_private/);assert.deepEqual(JSON.parse(fs.readFileSync(f.marker)),f.original);
 f.state.directoryPrivate=true;await registerControlOwner(f.service,f.settings,{inspect:f.inspect});f.state.chain=[f.worker,f.server,f.gateway];f.state.directoryPrivate=false;await assert.rejects(findControlOwner(f.settings,{inspect:f.inspect}),/control_owner_unavailable/);
});
test('duplicate live owner records are ambiguous and cannot pick a service by directory order',async t=>{
 const f=fixture(t);await registerControlOwner(f.service,f.settings,{inspect:f.inspect});const second=path.join(f.parent,'cot-'+randomUUID());fs.mkdirSync(second);fs.copyFileSync(f.marker,path.join(second,'owner.json'));f.state.chain=[f.worker,f.server,f.gateway];await assert.rejects(findControlOwner(f.settings,{inspect:f.inspect}),/control_owner_not_unique/);
});
test('registration never overwrites changed provenance or a service from another gateway',async t=>{
 const f=fixture(t);fs.writeFileSync(f.marker,JSON.stringify({...f.original,pid:123}));await assert.rejects(registerControlOwner(f.service,f.settings,{inspect:f.inspect}),/control_owner_marker_changed/);
 fs.writeFileSync(f.marker,JSON.stringify(f.original));f.state.chain=[{...f.server,parentPid:123},{...f.gateway,pid:123}];await assert.rejects(registerControlOwner(f.service,f.settings,{inspect:f.inspect}),/control_owner_process_mismatch/);assert.deepEqual(JSON.parse(fs.readFileSync(f.marker)),f.original);
});
test('an unrelated malformed directory cannot redirect discovery or become a cleanup target',async t=>{
 const f=fixture(t);await registerControlOwner(f.service,f.settings,{inspect:f.inspect});const unrelated=path.join(f.parent,'cot-'+randomUUID());fs.mkdirSync(unrelated);fs.writeFileSync(path.join(unrelated,'owner.json'),'broken');f.state.chain=[f.worker,f.server,f.gateway];assert.equal((await findControlOwner(f.settings,{inspect:f.inspect})).directory,f.directory);assert.equal(fs.readFileSync(path.join(unrelated,'owner.json'),'utf8'),'broken');
});
test('junctions cannot duplicate or redirect a valid private owner directory',async t=>{
 const f=fixture(t);await registerControlOwner(f.service,f.settings,{inspect:f.inspect});const link=path.join(f.parent,'cot-'+randomUUID());fs.symlinkSync(f.directory,link,'junction');f.state.chain=[f.worker,f.server,f.gateway];assert.equal((await findControlOwner(f.settings,{inspect:f.inspect})).directory,f.directory);assert.equal(fs.readFileSync(path.join(link,'owner.json'),'utf8'),fs.readFileSync(f.marker,'utf8'));fs.rmdirSync(link);
});
test('the final private-directory check must still inspect the original caller process',async t=>{
 const f=fixture(t);await registerControlOwner(f.service,f.settings,{inspect:f.inspect});f.state.chain=[f.worker,f.server,f.gateway];const inspect=async(pid,directory,timeout)=>{const actual=await f.inspect(pid,directory,timeout);if(directory)actual.chain[0].pid++;return actual;};await assert.rejects(findControlOwner(f.settings,{inspect}),/control_owner_unavailable/);
});
async function handoffFixture(t){
 const f=fixture(t);await registerControlOwner(f.service,f.settings,{inspect:f.inspect});
 const agent={...f.worker,pid:902,parentPid:800},standalone={...f.worker,pid:903,parentPid:902};
 const chains=new Map([[f.worker.pid,[f.worker,f.server,f.gateway]],[standalone.pid,[standalone,agent]]]);
 const inspect=async(pid,directory)=>({ok:true,chain:structuredClone(chains.get(pid)||[]),directoryPrivate:directory?f.state.directoryPrivate:undefined});
 const handoff=await createControlHandoff(f.settings,agent,{inspect});
 const runtimeFile=path.join(f.parent,'standalone-runtime.json');
 const pipe='app-tools-pipe';
 const save=(value=handoff,connection=pipe)=>fs.writeFileSync(runtimeFile,JSON.stringify({CODEX_APP_TOOLS_PIPE_PATH:connection,controlHandoff:value}));
 save();
 const find=()=>findStandaloneControlOwner({...f.settings,pid:standalone.pid,runtimeFile,pipe},{inspect});
 return {...f,agent,standalone,chains,handoff,runtimeFile,save,find};
}
test('a live Desktop MCP can hand off its exact service to the intended Agent child',async t=>{
 const f=await handoffFixture(t);
 const found=await f.find();
 assert.equal(found.serverPid,f.server.pid);
 assert.equal(found.socketPath,f.service.socketPath);
});
test('the Agent rejects a stale handoff after publisher or recipient PID reuse',async t=>{
 const f=await handoffFixture(t);
 for(const [pid,index] of [[f.worker.pid,0],[f.standalone.pid,1]]){
  const chain=f.chains.get(pid),old=chain[index];
  chain[index]={...old,createdAt:'2026-12-02T01:00:00.0000000Z'};
  await assert.rejects(f.find(),/control_owner_unavailable/);
  chain[index]=old;
 }
});
test('the Agent rejects unrelated ancestry, changed owner, app-tools transport and public directory',async t=>{
 const f=await handoffFixture(t);
 const chain=f.chains.get(f.worker.pid);f.chains.set(f.worker.pid,[chain[0]]);
 await assert.rejects(f.find(),/control_owner_unavailable/);f.chains.set(f.worker.pid,chain);
 f.save({...f.handoff,owner:{...f.handoff.owner,nonce:randomUUID()}});
 await assert.rejects(f.find(),/control_owner_unavailable/);
 f.save(f.handoff,'other');await assert.rejects(f.find(),/control_owner_unavailable/);
 f.save();f.state.directoryPrivate=false;await assert.rejects(f.find(),/control_owner_unavailable/);
});

test('a short-lived MCP can exit while an earlier publisher still verifies the same service',async t=>{
 const f=await handoffFixture(t);
 const temporary={...f.worker,pid:904};
 f.save({...f.handoff,publisher:temporary,otherPublishers:[f.worker]});
 assert.deepEqual(await f.find(),f.handoff.owner);
 f.chains.get(f.worker.pid)[0]={...f.worker,createdAt:'reused'};
 await assert.rejects(f.find(),/control_owner_unavailable/);
 f.chains.get(f.worker.pid)[0]=f.worker;
 f.save({...f.handoff,publisher:temporary,otherPublishers:[f.worker],owner:{...f.handoff.owner,nonce:randomUUID()}});
 await assert.rejects(f.find(),/control_owner_unavailable/);
});
