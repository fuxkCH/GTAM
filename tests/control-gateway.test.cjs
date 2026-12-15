const test=require('node:test'),assert=require('node:assert/strict'),{EventEmitter}=require('node:events'),{PassThrough}=require('node:stream');
const {isDesktopServer,runGateway,delegateNative}=require('../lib/control-gateway.cjs');
test('only a default-transport long-running app-server is routed through the gateway',()=>{
 for(const args of [['app-server'],['-c','features.code_mode_host=true','app-server','--analytics-default-enabled'],['--config=x=1','--enable','flag','app-server']])assert.equal(isDesktopServer(args),true,JSON.stringify(args));
 for(const args of [[],['--version'],['exec','app-server'],['-c','key=app-server','exec'],['app-server','proxy','--sock','C:/socket'],['app-server','daemon','version'],['app-server','generate-json-schema'],['app-server','--help'],['app-server','--print-startup-config'],['app-server','--startup-oauth'],['app-server','--startup-sign-out'],['app-server','--listen','unix://C:/socket'],['app-server','--listen=stdio://'],['app-server','--stdio']])assert.equal(isDesktopServer(args),false,JSON.stringify(args));
});
test('ordinary native commands retain exact arguments, environment, streams and exit code',async()=>{
 const options={executable:'native.exe',args:['exec','a b','quote"value','C:/trailing/'],env:{ORIGINAL:'preserve'},input:{fd:0},output:{fd:1},error:{fd:2},timeoutMs:1000};let calls=0;
 const result=await runGateway(options,{delegate:async value=>{calls++;assert.equal(value,options);return 37;},startServer:()=>{throw Error('must not start service');}});
 assert.equal(calls,1);assert.deepEqual(result,{mode:'native',exitCode:37});
});
test('native delegation inherits the original file descriptors without text conversion or a shell',async()=>{
 let spawned;const options={executable:'native.exe',args:['--version'],env:{ORIGINAL:'preserve'},input:{fd:0},output:{fd:1},error:{fd:2},spawnImpl:(executable,args,settings)=>{spawned={executable,args,settings};const child=new EventEmitter();queueMicrotask(()=>child.emit('close',23,null));return child;}};
 assert.equal(await delegateNative(options),23);assert.deepEqual(spawned,{executable:'native.exe',args:['--version'],settings:{env:options.env,windowsHide:true,stdio:[0,1,2]}});
});
function fixture(){
 const calls=[],input=new PassThrough(),output=new PassThrough(),error=new PassThrough();
 const server={pid:123,directory:'C:/private',socketPath:'C:/private/server.sock',close:async()=>calls.push('server-close')};
 let closing;const transport={pid:124,close:()=>closing??=Promise.resolve().then(()=>calls.push('proxy-close'))};
 const options={executable:'native.exe',args:['-c','key="quoted value"','app-server'],env:{ORIGINAL:'preserve',CODEX_HOME:'isolated-home'},input,output,error,timeoutMs:1000};
 const deps={startServer:async value=>{calls.push('server-start');assert.equal(value.executable,options.executable);assert.equal(value.args,options.args);assert.equal(value.env,options.env);return server;},register:async(value,settings)=>{calls.push('owner-register');assert.equal(value,server);assert.equal(settings.home,options.env.CODEX_HOME);},open:async value=>{calls.push('proxy-open');assert.equal(value.socketPath,server.socketPath);return transport;},bridge:async value=>{calls.push('bridge');assert.equal(value.input,input);assert.equal(value.output,output);assert.equal(value.transport,transport);await transport.close();},delegate:async()=>{throw Error('must not replay as a second stdio service');}};
 return {options,deps,calls,server,transport};
}
test('the Desktop bridge and control proxy use one owned service and close it in order',async()=>{
 const f=fixture();assert.deepEqual(await runGateway(f.options,f.deps),{mode:'gateway',exitCode:0});assert.deepEqual(f.calls,['server-start','owner-register','proxy-open','bridge','proxy-close','server-close']);
});
test('failure to connect a proxy stops its owned service without replaying Desktop work',async()=>{
 const f=fixture();f.deps.open=async()=>{throw Error('proxy_failed');};await assert.rejects(runGateway(f.options,f.deps),/proxy_failed/);assert.deepEqual(f.calls,['server-start','owner-register','server-close']);
});
test('bridge failure still closes its proxy and server without starting another service',async()=>{
 const f=fixture();f.deps.bridge=async()=>{throw Error('bridge_failed');};await assert.rejects(runGateway(f.options,f.deps),/bridge_failed/);assert.deepEqual(f.calls,['server-start','owner-register','proxy-open','proxy-close','server-close']);
});
test('unconfirmed cleanup preserves the original failure and exact owned process identity',async()=>{
 const f=fixture();f.deps.bridge=async()=>{throw Error('bridge_failed');};f.server.close=async()=>{throw Error('control_server_exit_unconfirmed');};
 await assert.rejects(runGateway(f.options,f.deps),error=>error.message==='bridge_failed'&&error.cleanupReason==='control_server_exit_unconfirmed'&&error.controlPid===123&&error.controlDirectory==='C:/private');
});
test('owner registration must finish before Desktop can send any messages',async()=>{
 const f=fixture();f.deps.register=async()=>{throw Error('owner_registration_failed');};await assert.rejects(runGateway(f.options,f.deps),/owner_registration_failed/);assert.deepEqual(f.calls,['server-start','server-close']);
});
