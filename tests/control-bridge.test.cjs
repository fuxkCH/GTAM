const test=require('node:test'),assert=require('node:assert/strict');
const {EventEmitter,once}=require('node:events'),{PassThrough,Writable}=require('node:stream');
const {bridgeJsonLines}=require('../lib/control-bridge.cjs');
function fixture(output=new PassThrough()){
 const input=new PassThrough(),socket=new EventEmitter(),sent=[];let closes=0;
 Object.assign(socket,{send:(line,callback)=>{sent.push(line);queueMicrotask(()=>{callback();socket.emit('sent');});},pause:()=>socket.emit('paused'),resume:()=>socket.emit('resumed')});
 const transport={socket,close:async()=>{closes++;}};return {input,output,socket,sent,transport,closes:()=>closes};
}
test('the bridge preserves Desktop requests, replies, notifications and server approvals without adding initialize',async()=>{
 const f=fixture(),received=[];f.output.on('data',bytes=>received.push(bytes.toString()));const running=bridgeJsonLines({...f,transport:f.transport});
 const request={id:7,method:'initialize',params:{clientInfo:{name:'desktop-test'}}},approval={id:'server-approval',method:'item/commandExecution/requestApproval',params:{threadId:'owned'}};
 let sent=once(f.socket,'sent');f.input.write(JSON.stringify(request)+String.fromCharCode(10));await sent;
 f.socket.emit('message',Buffer.from(JSON.stringify({id:7,result:{userAgent:'owned-server'}})),false);f.socket.emit('message',Buffer.from(JSON.stringify(approval)),false);
 const answer={id:'server-approval',result:{decision:'accept'}};sent=once(f.socket,'sent');f.input.write(JSON.stringify(answer)+String.fromCharCode(10));await sent;
 const notice={method:'thread/status/changed',params:{threadId:'owned'}};f.socket.emit('message',Buffer.from(JSON.stringify(notice)),false);
 f.input.end();await running;assert.deepEqual(f.sent.map(JSON.parse),[request,answer]);assert.deepEqual(received.map(x=>JSON.parse(x)),[{id:7,result:{userAgent:'owned-server'}},approval,notice]);assert.equal(f.closes(),1);
});
test('stdout backpressure pauses the socket until the Desktop reader drains it',async()=>{
 let finish;const f=fixture(new Writable({highWaterMark:1,write:(bytes,encoding,done)=>{finish=done;}})),running=bridgeJsonLines({...f,transport:f.transport});
 const paused=once(f.socket,'paused');f.socket.emit('message',Buffer.from('{"method":"notice"}'),false);await paused;
 const resumed=once(f.socket,'resumed');finish();await resumed;f.input.end();await running;
});
test('an unexpected backend disconnect ends the bridge instead of silently dropping Desktop work',async()=>{
 const f=fixture(),running=bridgeJsonLines({...f,transport:f.transport});f.socket.emit('close');await assert.rejects(running,/control_bridge_disconnected/);assert.equal(f.closes(),1);assert.deepEqual(f.sent,[]);
});
test('an invalid binary message fails the plain JSON bridge and closes only its own proxy',async()=>{
 const f=fixture(),running=bridgeJsonLines({...f,transport:f.transport});f.socket.emit('message',Buffer.from([1,2,3]),true);await assert.rejects(running,/control_bridge_binary_message/);assert.equal(f.closes(),1);
});
