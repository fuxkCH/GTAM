const test = require('node:test');
const assert = require('node:assert/strict');
const {controlStatus} = require('../lib/control-status.cjs');
const agent = {pid:10,parentPid:1,createdAt:'agent',executable:'E:/node.exe'};
const monitor = {pid:11,parentPid:10,createdAt:'monitor',executable:'E:/node.exe'};
const owner = {serverPid:20,gatewayPid:19,nonce:'owner',directory:'E:/temp/owner',socketPath:'E:/temp/owner/server.sock',executable:'E:/codex.exe'};
function fixture() {
 const files = {
  'standalone.json':{running:true,version:'1.3.0',sourceRoot:'E:/plugin',agentPid:10,agentOwner:agent,monitorPid:11,monitorOwner:monitor},
  'standalone-runtime.json':{CODEX_THREAD_ID:'thread',CODEX_APP_TOOLS_PIPE_PATH:'pipe',controlHandoff:{agent,owner}}
 };
 const calls=[];
 const deps={
  read:file=>files[require('node:path').basename(file)]||null,
  inspect:async pid=>({chain:pid===10?[agent]:[monitor,agent]}),
  find:async()=>owner,
  connect:async()=>({request:async(method,args)=>{calls.push(method);return method==='hooks/list'?{data:[{hooks:[{pluginId:'GTAM@gtam-local',enabled:true,trustStatus:'trusted'}],errors:[]}]}:{data:['thread']};},close:async()=>calls.push('close')}),
  app:()=>({call:async(tool,args)=>{calls.push(tool);return {threadId:args.threadId};}})
 };
 return {files,calls,deps,options:{dataRoot:'E:/data',home:'E:/home',installedRoot:'E:/plugin',version:'1.3.0',entryDirectory:'E:/entry'}};
}
test('status reports native, Agent handoff, AppTools and hook trust only after live read-only probes',async()=>{
 const f=fixture(),result=await controlStatus(f.options,f.deps);
 assert.equal(result.native.state,'connected');assert.equal(result.agent.state,'running');assert.equal(result.handoff.state,'connected');assert.equal(result.appTools.state,'connected');assert.equal(result.hooks.state,'trusted');
 assert.deepEqual(f.calls,['thread/loaded/list','hooks/list','read_thread','close']);
});
test('saved running flags cannot authorize a replaced Agent PID',async()=>{
 const f=fixture();f.deps.inspect=async()=>({chain:[{...agent,createdAt:'different'}]});
 const result=await controlStatus(f.options,f.deps);assert.equal(result.agent.state,'unverified');assert.notEqual(result.native.state,'connected');assert.deepEqual(f.calls,[]);
});
test('an installed Agent with no MCP handoff reports a pending chat connection',async()=>{
 const f=fixture();delete f.files['standalone-runtime.json'];
 const result=await controlStatus(f.options,f.deps);assert.equal(result.agent.state,'running');assert.equal(result.handoff.state,'pending_chat');assert.equal(result.appTools.state,'pending_chat');assert.deepEqual(f.calls,[]);
});
test('an RPC refusal cannot report a native connection even when owner discovery succeeded',async()=>{
 const f=fixture();f.deps.connect=async()=>{throw Error('rpc_refused');};
 const result=await controlStatus(f.options,f.deps);assert.equal(result.native.state,'unavailable');assert.equal(result.native.reason,'rpc_refused');
});
test('an owner change after diagnostic reads revokes handoff connectivity',async()=>{
 const f=fixture();let attempts=0;f.deps.find=async()=>{if(++attempts>1)throw Error('control_owner_unavailable');return owner;};
 const result=await controlStatus(f.options,f.deps);assert.equal(result.handoff.state,'unverified');assert.equal(result.appTools.state,'unverified');assert.equal(result.hooks.state,'unknown');assert.notEqual(result.native.state,'connected');
});
test('untrusted hooks are reported while a verified native read stays connected',async()=>{
 const f=fixture();f.deps.connect=async()=>({request:async method=>method==='hooks/list'?{data:[{hooks:[{pluginId:'GTAM@gtam-local',enabled:true,trustStatus:'untrusted'}]}]}:{data:[]},close:async()=>{}});
 const result=await controlStatus(f.options,f.deps);assert.equal(result.native.state,'connected');assert.equal(result.hooks.state,'review_required');
});

test('a stale MCP publisher cannot override a separately verified Desktop connection', async () => {
 const f = fixture();
 f.files['installation.json'] = {launcherDirectory:'E:/entry',environment:{nativePath:'E:/codex.exe'}};
 f.files['last-start.json'] = {desktop:{pid:101},launcher:'E:/entry/control-launcher.exe'};
 f.deps.verify = async () => ({nativeOwnerVerified:true,owner});
 f.deps.find = async () => { throw Error('control_owner_unavailable'); };
 const result = await controlStatus(f.options, f.deps);
 assert.equal(result.native.state, 'connected');
 assert.equal(result.handoff.state, 'unverified');
 assert.equal(result.handoff.reason, 'control_owner_unavailable');
 assert.deepEqual(f.calls, []);
});

test('another live native server cannot stand in for the Desktop being checked', async () => {
 const f = fixture();
 f.files['installation.json'] = {launcherDirectory:'E:/entry',environment:{nativePath:'E:/codex.exe'}};
 f.files['last-start.json'] = {desktop:{pid:101},launcher:'E:/entry/control-launcher.exe'};
 f.deps.verify = async () => ({nativeOwnerVerified:true,owner});
 f.deps.find = async () => ({...owner,serverPid:21});
 const result = await controlStatus(f.options, f.deps);
 assert.equal(result.native.state, 'connected');
 assert.equal(result.handoff.state, 'unverified');
 assert.equal(result.handoff.reason, 'control_handoff_owner_mismatch');
 assert.deepEqual(f.calls, []);
});

test('Desktop MCP without a caller ID verifies AppTools through a loaded chat on the same server', async () => {
 const f = fixture();
 delete f.files['standalone-runtime.json'].CODEX_THREAD_ID;
 let checked;
 f.deps.app = (threadId, options) => ({call: async (name, args) => {
  checked = {threadId, pipe: options.pipe, name, args};
  return {threadId};
 }});
 const result = await controlStatus(f.options, f.deps);
 assert.deepEqual(checked, {threadId:'thread', pipe:'pipe', name:'read_thread', args:{threadId:'thread', includeTurns:false}});
 assert.equal(result.appTools.state, 'connected');
});

test('an empty loaded list keeps AppTools pending while the native handoff is live', async () => {
 const f = fixture();
 delete f.files['standalone-runtime.json'].CODEX_THREAD_ID;
 f.deps.connect = async () => ({request: async () => ({data:[]}), close: async () => {}});
 const result = await controlStatus(f.options, f.deps);
 assert.equal(result.handoff.state, 'connected');
 assert.equal(result.appTools.state, 'pending_chat');
 assert.deepEqual(f.calls, []);
});

function desktopCheck() {
 const f = fixture();
 f.options.ownerWaitMs = 15000;
 f.files['installation.json'] = {launcherDirectory:'E:/entry',environment:{nativePath:'E:/codex.exe'}};
 f.files['last-start.json'] = {desktop:{pid:101},launcher:'E:/entry/control-launcher.exe',nativeOwnerVerified:true,owner};
 delete f.files['standalone-runtime.json'];
 return f;
}

test('installer rechecks the same Desktop when its initial app-server is replaced before chat handoff', async () => {
 const f = desktopCheck();
 const attempts = [];
 f.deps.verify = async settings => {
  attempts.push(settings);
  if (attempts.length === 1) throw Error('control_owner_unavailable');
  if (attempts.length === 2) throw Error('desktop_entry_owner_changed');
  return {nativeOwnerVerified:true, owner:{...owner, serverPid:21}};
 };
 const result = await controlStatus(f.options, f.deps);
 assert.equal(result.native.state, 'connected');
 assert.deepEqual(attempts.map(check => check.desktop.pid), [101, 101, 101]);
 assert.equal(result.handoff.state, 'pending_chat');
 assert.deepEqual(f.calls, []);
});

test('installer never trusts a saved connection when the Desktop identity changed or owners are ambiguous', async () => {
 for (const reason of ['desktop_entry_identity_changed', 'control_owner_not_unique']) {
  const f = desktopCheck();
  let attempts = 0;
  f.deps.verify = async () => { attempts++; throw Error(reason); };
  const result = await controlStatus(f.options, f.deps);
  assert.deepEqual(result.native, {state:'unavailable', reason});
  assert.equal(attempts, 1);
 }
});

test('an expired owner wait and the default MCP probe return the live failure without replaying the receipt', async () => {
 for (const ownerWaitMs of [undefined, 1]) {
  const f = desktopCheck();
  f.options.ownerWaitMs = ownerWaitMs;
  let attempts = 0;
  f.deps.verify = async () => {
   attempts++;
   await new Promise(resolve => setTimeout(resolve, 5));
   throw Error('control_owner_unavailable');
  };
  const result = await controlStatus(f.options, f.deps);
  assert.deepEqual(result.native, {state:'unavailable', reason:'control_owner_unavailable'});
  assert.equal(attempts, 1);
 }
});

test('a slow Windows process query retries on the same Desktop before advising a restart', async () => {
 const f = desktopCheck();
 let attempts = 0;
 f.deps.verify = async ({desktop}) => {
  assert.equal(desktop.pid, 101);
  if (++attempts === 1) throw Error('desktop_process_timeout');
  return {nativeOwnerVerified:true, owner};
 };
 const status = await controlStatus(f.options, f.deps);
 assert.equal(status.native.state, 'connected');
 assert.equal(attempts, 2);
});
