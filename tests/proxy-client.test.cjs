const test=require('node:test'),assert=require('node:assert/strict'),net=require('node:net');
const {once,EventEmitter}=require('node:events'),{PassThrough}=require('node:stream');
const {WebSocketServer}=require('../vendor/ws');
const {connectControl}=require('../lib/control-client.cjs');
async function fixture(t,handler){
 const server=new WebSocketServer({host:'127.0.0.1',port:0}),children=[],messages=[];await once(server,'listening');
 server.on('connection',ws=>ws.on('message',bytes=>{const message=JSON.parse(bytes);messages.push(message);if(message.method==='initialize')ws.send(JSON.stringify({id:message.id,result:{userAgent:'isolated-test'}}));else if(message.id!=null)handler?.(ws,message);}));
 const spawnImpl=(executable,args,options)=>{
  const child=new EventEmitter(),socket=net.connect(server.address().port,'127.0.0.1');
  Object.assign(child,{stdin:new PassThrough(),stdout:new PassThrough(),stderr:new PassThrough(),exitCode:null,signalCode:null,pid:100+children.length,executable,args,options,kills:0});
  child.stdin.pipe(socket);socket.pipe(child.stdout);socket.on('error',error=>child.stdout.destroy(error));
  socket.once('close',()=>{child.exitCode=0;child.emit('close',0,null);});
  child.kill=()=>{child.kills++;socket.destroy();return true;};children.push(child);return child;
 };
 t.after(async()=>{for(const ws of server.clients)ws.terminate();for(const child of children)if(child.exitCode===null)child.kill();await new Promise(resolve=>server.close(resolve));});
 return {spawnImpl,children,messages,server};
}
const options=spawnImpl=>({executable:'owned-codex.exe',socketPath:'C:/owned/control.sock',timeoutMs:1000,spawnImpl});
test('native proxy uses a verified WebSocket connection and correlates out-of-order JSON-RPC responses',async t=>{
 const waiting=[];const f=await fixture(t,(ws,message)=>{waiting.push(message);if(waiting.length===2)for(const item of waiting.reverse())ws.send(JSON.stringify({id:item.id,result:{method:item.method}}));});
 const client=await connectControl(options(f.spawnImpl));
 assert.deepEqual(f.children[0].args,['app-server','proxy','--sock','C:/owned/control.sock']);assert.equal(f.children[0].options.windowsHide,true);
 const results=await Promise.all([client.request('thread/loaded/list',{}),client.request('thread/goal/get',{threadId:'exact-source'})]);
 assert.deepEqual(results,[{method:'thread/loaded/list'},{method:'thread/goal/get'}]);await client.close();assert.equal(f.children[0].kills,1);
});
test('a failed durable send-boundary callback sends no Compact command',async t=>{
 const f=await fixture(t),client=await connectControl(options(f.spawnImpl));
 await assert.rejects(client.request('thread/compact/start',{threadId:'exact-source'},{beforeSend:async()=>{throw new Error('state_write_failed');}}),error=>error.message==='state_write_failed'&&error.delivery==='not_sent');
 assert.equal(f.messages.filter(x=>x.method==='thread/compact/start').length,0);await client.close();
});
test('a lost response after the request was sent is unknown delivery, not permission to repeat',async t=>{
 const f=await fixture(t,ws=>ws.terminate()),client=await connectControl(options(f.spawnImpl));let boundary=false;
 await assert.rejects(client.request('thread/compact/start',{threadId:'exact-source'},{beforeSend:()=>{boundary=true;}}),error=>error.delivery==='unknown');assert.equal(boundary,true);await client.close();
});
test('a JSON-RPC rejection preserves its code without claiming that all server errors are safe to retry',async t=>{
 const f=await fixture(t,(ws,message)=>ws.send(JSON.stringify({id:message.id,error:{code:-32601,message:'Method not found'}}))),client=await connectControl(options(f.spawnImpl));
 await assert.rejects(client.request('thread/compact/start',{threadId:'exact-source'}),error=>error.rpcCode===-32601&&error.delivery==='response_error');await client.close();
});
test('request timeout after sending stays unknown and shutdown leaves no proxy child',async t=>{
 const f=await fixture(t),client=await connectControl(options(f.spawnImpl));
 await assert.rejects(client.request('thread/compact/start',{threadId:'exact-source'},{timeoutMs:30}),error=>error.message==='control_request_timeout'&&error.delivery==='unknown');await client.close();assert.equal(f.children[0].exitCode,0);
});
test('a proxy launch failure cannot be mistaken for a sent command',async()=>{
 let child;const spawnImpl=()=>{child=new EventEmitter();Object.assign(child,{stdin:new PassThrough(),stdout:new PassThrough(),stderr:new PassThrough(),exitCode:null,signalCode:null,kill:()=>true});queueMicrotask(()=>{child.emit('error',Object.assign(new Error('missing executable'),{code:'ENOENT'}));child.exitCode=-1;child.emit('close',-1,null);});return child;};
 await assert.rejects(connectControl(options(spawnImpl)),error=>error.delivery==='not_sent');
});
test('connection loss during the durable callback remains definitely unsent',async t=>{
 const f=await fixture(t),client=await connectControl(options(f.spawnImpl));
 await assert.rejects(client.request('thread/compact/start',{threadId:'exact-source'},{beforeSend:async()=>{const closed=once(client.events,'closed');for(const ws of f.server.clients)ws.terminate();await closed;}}),error=>error.delivery==='not_sent');
 assert.equal(f.messages.filter(x=>x.method==='thread/compact/start').length,0);await client.close();
});
test('a malformed JSON-RPC value cannot crash the worker or authorize fallback after sending',async t=>{
 const f=await fixture(t,ws=>ws.send('null')),client=await connectControl(options(f.spawnImpl));
 await assert.rejects(client.request('thread/compact/start',{threadId:'exact-source'}),error=>error.message==='control_invalid_message'&&error.delivery==='unknown');await client.close();
});
test('concurrent teardown closes its proxy once and rejects pending delivery as unknown',async t=>{
 let received;const seen=new Promise(resolve=>received=resolve),f=await fixture(t,()=>received()),client=await connectControl(options(f.spawnImpl));
 const rejected=assert.rejects(client.request('thread/compact/start',{threadId:'exact-source'}),error=>error.delivery==='unknown');await seen;await Promise.all([client.close(),client.close()]);await rejected;assert.equal(f.children[0].kills,1);
});
for(const body of [{},{error:null},{result:{},error:{code:-32601,message:'Method not found'}},{error:{code:'-32601',message:'Method not found'}}])test('a malformed correlated response cannot authorize success or fallback: '+JSON.stringify(body),async t=>{
 const f=await fixture(t,(ws,message)=>ws.send(JSON.stringify({id:message.id,...body}))),client=await connectControl(options(f.spawnImpl));
 await assert.rejects(client.request('thread/compact/start',{threadId:'exact-source'}),error=>error.message==='control_invalid_message'&&error.delivery==='unknown');await client.close();
});
