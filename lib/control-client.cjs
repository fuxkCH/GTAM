const {spawn}=require('node:child_process'),{Duplex}=require('node:stream'),{EventEmitter}=require('node:events');
const {randomUUID}=require('node:crypto'),WebSocket=require('../vendor/ws');
const version=require('../.codex-plugin/plugin.json').version;
// Keep only one small diagnostic tail; never retain request or response bodies.
const STDERR_LIMIT=1024;
const failure=(message,delivery,cause)=>Object.assign(new Error(message,{cause}),{delivery});
async function openProxy({executable,socketPath,timeoutMs,spawnImpl=spawn}) {
 let child;try{child=spawnImpl(executable,['app-server','proxy','--sock',socketPath],{windowsHide:true,stdio:['pipe','pipe','pipe']});}catch(error){throw failure(error.message,'not_sent',error);}
 let exited=false,stderr='',resolveExit;const closed=new Promise(resolve=>resolveExit=resolve);
 child.stderr.on('data',bytes=>stderr=(stderr+bytes).slice(-STDERR_LIMIT));
 const stream=Duplex.from({writable:child.stdin,readable:child.stdout});
 const socket=new WebSocket('ws://localhost/rpc',{createConnection:()=>stream,perMessageDeflate:false,handshakeTimeout:timeoutMs});
 socket.on('error',()=>{});
 child.once('error',error=>stream.destroy(error));
 child.once('close',(code,signal)=>{exited=true;resolveExit();if(socket.readyState!==WebSocket.CLOSED)stream.destroy(new Error('control_proxy_closed: '+(code??signal)+(stderr?': '+stderr:'')));});
 let closing;function close(){return closing??=(async()=>{
  if(socket.readyState!==WebSocket.CLOSED)socket.terminate();
  stream.destroy();if(!exited)child.kill();
  let timer;try{await Promise.race([closed,new Promise((_,reject)=>timer=setTimeout(()=>reject(new Error('control_proxy_exit_unconfirmed')),timeoutMs))]);}finally{clearTimeout(timer);}
 })();}
 try{await new Promise((resolve,reject)=>{const cleanup=()=>{socket.off('open',opened);socket.off('error',rejected);socket.off('close',ended);};const opened=()=>{cleanup();resolve();},rejected=error=>{cleanup();reject(error);},ended=()=>rejected(new Error('control_closed_before_initialize'));socket.once('open',opened);socket.once('error',rejected);socket.once('close',ended);});}
 catch(error){const result=failure(error.message,'not_sent',error);try{await close();}catch(cleanup){result.cleanupReason=cleanup.message;}throw result;}
 return {socket,close,pid:child.pid};
}
async function connectControl(options) {
 const transport=await openProxy(options),{socket}=transport,events=new EventEmitter(),pending=new Map(),prefix='compact-control:'+randomUUID()+':';let sequence=0;
 function rejectPending(message,cause){for(const request of pending.values()){clearTimeout(request.timer);request.reject(failure(message,'unknown',cause));}pending.clear();}
 socket.on('error',error=>rejectPending('control_connection_error',error));
 socket.on('close',()=>{rejectPending('control_connection_closed');events.emit('closed');});
 socket.on('message',(bytes,binary)=>{
  let message;try{if(binary)throw new Error('control_binary_message');message=JSON.parse(bytes.toString());if(!message||typeof message!=='object'||Array.isArray(message))throw new Error('control_invalid_rpc_value');}catch(error){rejectPending('control_invalid_message',error);socket.terminate();return;}
  const request=pending.get(message.id);
  if(request){
   const result=Object.hasOwn(message,'result'),error=Object.hasOwn(message,'error');
   if(result===error||error&&(!message.error||!Number.isSafeInteger(message.error.code)||typeof message.error.message!=='string')){rejectPending('control_invalid_message');socket.terminate();return;}
   pending.delete(message.id);clearTimeout(request.timer);if(error){const reason=failure(message.error.message,'response_error');reason.rpcCode=message.error.code;request.reject(reason);}else request.resolve(message.result);
  }
  else if(message.method)events.emit(message.id==null?'notification':'serverRequest',message);
 });
 const request=async(method,params,{beforeSend,timeoutMs=options.timeoutMs}={})=>{
  const id=prefix+(++sequence),payload=JSON.stringify({jsonrpc:'2.0',id,method,params});
  if(socket.readyState!==WebSocket.OPEN)throw failure('control_not_connected','not_sent');
  try{await beforeSend?.();}catch(error){throw Object.assign(error,{delivery:'not_sent'});}
  if(socket.readyState!==WebSocket.OPEN)throw failure('control_not_connected','not_sent');
  return new Promise((resolve,reject)=>{
   const record={resolve,reject,timer:setTimeout(()=>{pending.delete(id);reject(failure('control_request_timeout','unknown'));},timeoutMs)};pending.set(id,record);
   try{socket.send(payload,error=>{if(error&&pending.delete(id)){clearTimeout(record.timer);reject(failure('control_send_failed','unknown',error));}});}catch(error){pending.delete(id);clearTimeout(record.timer);reject(failure('control_send_failed','unknown',error));}
  });
 };
 const client={request,events,close:transport.close,pid:transport.pid};
 try{client.initialization=await request('initialize',{clientInfo:{name:'compact_on_trigger_control',version},capabilities:{experimentalApi:true}});socket.send(JSON.stringify({jsonrpc:'2.0',method:'initialized'}));return client;}
 catch(error){try{await transport.close();}catch(cleanup){error.cleanupReason=cleanup.message;}throw Object.assign(error,{delivery:'not_sent'});}
}
module.exports={openProxy,connectControl};
