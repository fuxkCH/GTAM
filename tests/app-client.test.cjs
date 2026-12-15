const test=require('node:test'),assert=require('node:assert/strict'),net=require('node:net');
const {AppClient}=require('../lib/app-client.cjs');
async function fixture(t){
 const sockets=new Set(),server=net.createServer(socket=>{sockets.add(socket);socket.on('error',()=>{});socket.on('close',()=>sockets.delete(socket));});await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
 t.after(async()=>{for(const socket of sockets)socket.destroy();await new Promise(resolve=>server.close(resolve));});return new AppClient('caller',{pipe:{host:'127.0.0.1',port:server.address().port},timeoutMs:1000});
}
test('a source read can shorten the existing socket timeout',{timeout:500},async t=>{const app=await fixture(t);await assert.rejects(app.call('read_thread',{threadId:'source'},{timeoutMs:20}),/app_tools_timeout/u);});
test('cancelling a source read closes its socket without waiting for the default timeout',async t=>{const app=await fixture(t),controller=new AbortController();const pending=app.call('read_thread',{threadId:'source'},{signal:controller.signal});controller.abort(new Error('source_read_timeout'));await assert.rejects(pending,/source_read_timeout/u);});
test('a successful source read still decodes its framed response with cancellation enabled',async t=>{
 const server=net.createServer(socket=>{socket.on('error',()=>{});socket.once('data',()=>{const data=Buffer.from(JSON.stringify({jsonrpc:'2.0',result:{success:true,contentItems:[{type:'inputText',text:JSON.stringify({thread:{id:'source'},turns:[]})}]}})),frame=Buffer.alloc(data.length+4);frame.writeUInt32LE(data.length);data.copy(frame,4);socket.end(frame);});});await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));t.after(()=>new Promise(resolve=>server.close(resolve)));
 const app=new AppClient('caller',{pipe:{host:'127.0.0.1',port:server.address().port}}),controller=new AbortController();assert.equal((await app.call('read_thread',{threadId:'source'},{signal:controller.signal,timeoutMs:1000})).thread.id,'source');controller.abort();
});
test('AppTools requests carry the explicitly saved caller host identity',async t=>{
 let request;const server=net.createServer(socket=>{socket.once('data',chunk=>{const size=chunk.readUInt32LE(),packet=JSON.parse(chunk.subarray(4,4+size));request=packet.params;const bytes=Buffer.from(JSON.stringify({jsonrpc:'2.0',id:packet.id,result:{success:true,contentItems:[{type:'inputText',text:JSON.stringify({thread:{id:'caller'}})}]}})),frame=Buffer.alloc(bytes.length+4);frame.writeUInt32LE(bytes.length);bytes.copy(frame,4);socket.end(frame);});});await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));t.after(()=>new Promise(resolve=>server.close(resolve)));
 const app=new AppClient('caller',{pipe:{host:'127.0.0.1',port:server.address().port},callerHostId:'saved-host'});await app.call('read_thread',{threadId:'caller'});assert.equal(request.hostId,'saved-host');
});
