const test=require('node:test'),assert=require('node:assert/strict');
const {readyGateway,watchOwner}=require('./research/desktop-readiness.cjs'),{inspectOwner}=require('../lib/control-owner.cjs'),{spawn}=require('node:child_process'),{once}=require('node:events');
test('Desktop readiness needs its successful collaboration modes response after feature enrollment',()=>{
 const rows=[{gatewayPid:12,event:'desktop_request',method:'collaborationMode/list'}];
 assert.equal(readyGateway(rows),undefined);
 rows.push({gatewayPid:12,event:'desktop_response',method:'collaborationMode/list',ok:true});
 assert.equal(readyGateway(rows),undefined);
 rows.push({gatewayPid:12,event:'desktop_response',method:'experimentalFeature/enablement/set',ok:true});
 assert.equal(readyGateway(rows),undefined);
 rows.push({gatewayPid:12,event:'desktop_response',method:'collaborationMode/list',ok:true});
 assert.equal(readyGateway(rows),12);
});
test('Desktop readiness cannot combine old and replacement owners or accept RPC errors',()=>{
 const rows=[{gatewayPid:12,event:'desktop_response',method:'experimentalFeature/enablement/set',ok:true},{gatewayPid:13,event:'desktop_response',method:'collaborationMode/list',ok:true}];
 assert.equal(readyGateway(rows),undefined);
 rows.push({gatewayPid:13,event:'desktop_response',method:'experimentalFeature/enablement/set',ok:true},{gatewayPid:13,event:'desktop_response',method:'collaborationMode/list',ok:false});
 assert.equal(readyGateway(rows),undefined);
 rows.push({gatewayPid:13,event:'desktop_response',method:'collaborationMode/list',ok:true});
 assert.equal(readyGateway(rows),13);
 rows.push({gatewayPid:13,event:'desktop_input_ended'});
 assert.equal(readyGateway(rows),undefined);
});
test('Late responses from an old Desktop gateway cannot declare its replacement ready',()=>{
 const rows=[{gatewayPid:12,event:'bridge_started'},{gatewayPid:12,event:'desktop_response',method:'experimentalFeature/enablement/set',ok:true},{gatewayPid:13,event:'bridge_started'},{gatewayPid:12,event:'desktop_response',method:'collaborationMode/list',ok:true}];
 assert.equal(readyGateway(rows),undefined);
});
test('Desktop readiness accepts successful thread and MCP responses after feature enrollment',()=>{
 const rows=[
  {gatewayPid:24,event:'bridge_started'},
  {gatewayPid:24,event:'desktop_response',method:'experimentalFeature/enablement/set',ok:true},
  {gatewayPid:24,event:'desktop_response',method:'thread/list',ok:true}
 ];
 assert.equal(readyGateway(rows),undefined);
 rows.push({gatewayPid:24,event:'desktop_response',method:'mcpServerStatus/list',ok:true});
 assert.equal(readyGateway(rows),24);
 rows.push({gatewayPid:25,event:'native_process_started',serverPid:26});
 assert.equal(readyGateway(rows),undefined);
 rows.push({gatewayPid:24,event:'desktop_response',method:'collaborationMode/list',ok:true});
 assert.equal(readyGateway(rows),undefined);
 rows.push({gatewayPid:25,event:'bridge_started'});
 rows.push({gatewayPid:25,event:'desktop_response',method:'experimentalFeature/enablement/set',ok:true});
 rows.push({gatewayPid:25,event:'desktop_response',method:'thread/list',ok:true});
 assert.equal(readyGateway(rows),undefined);
 rows.push({gatewayPid:25,event:'desktop_response',method:'mcpServerStatus/list',ok:true});
 assert.equal(readyGateway(rows),25);
});
test('Desktop sandbox setup retires its owner until the replacement completes initialization',()=>{
 const rows=[
  {gatewayPid:24,event:'bridge_started'},
  {gatewayPid:24,event:'desktop_response',method:'experimentalFeature/enablement/set',ok:true},
  {gatewayPid:24,event:'desktop_response',method:'windowsSandbox/setupStart',ok:true},
  {gatewayPid:24,event:'sandbox_setup_completed',ok:true},
  {gatewayPid:24,event:'desktop_response',method:'collaborationMode/list',ok:true}
 ];
 assert.equal(readyGateway(rows),undefined);
 rows.push({gatewayPid:25,event:'native_process_started',serverPid:26});
 rows.push({gatewayPid:25,event:'bridge_started'});
 rows.push({gatewayPid:25,event:'desktop_response',method:'experimentalFeature/enablement/set',ok:true});
 rows.push({gatewayPid:25,event:'desktop_response',method:'thread/list',ok:true});
 rows.push({gatewayPid:25,event:'desktop_response',method:'mcpServerStatus/list',ok:true});
 assert.equal(readyGateway(rows),25);
});
test('Owner exit watcher holds the verified process and reports exit without transport polling',{skip:process.platform!=='win32',timeout:20000},async()=>{
 const child=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{windowsHide:true,stdio:'ignore'}),closed=once(child,'close');let watcher;
 try{const identity=(await inspectOwner(child.pid,undefined,15000)).chain[0];watcher=await watchOwner(identity,15000);child.kill();assert.equal(await watcher.ended,'native_owner_process_exited');}finally{child.kill();await closed;await watcher?.close();}
});
test('Owner exit watcher rejects a reused identity without stopping that process',{skip:process.platform!=='win32',timeout:20000},async()=>{
 const identity=(await inspectOwner(process.pid,undefined,15000)).chain[0];
 await assert.rejects(watchOwner({...identity,createdAt:'2000-01-01T00:00:00.0000000Z'},15000),/owner_watch_identity_changed/);
 assert.doesNotThrow(()=>process.kill(process.pid,0));
});
