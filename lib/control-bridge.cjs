const readline=require('node:readline');
async function bridgeJsonLines({input,output,transport}) {
 const {socket}=transport,reader=readline.createInterface({input,crlfDelay:Infinity});
 let stopped=false,rejectDisconnected;const disconnected=new Promise((_,reject)=>rejectDisconnected=reject);
 const fail=error=>{if(!stopped){stopped=true;rejectDisconnected(error);}};
 const closed=()=>fail(new Error('control_bridge_disconnected')),error=reason=>fail(reason),drained=()=>socket.resume();
 const message=(bytes,binary)=>{
  if(stopped)return;
  if(binary)return fail(new Error('control_bridge_binary_message'));
  try{if(!output.write(bytes.toString()+String.fromCharCode(10)))socket.pause();}catch(reason){fail(reason);}
 };
 socket.on('close',closed);socket.on('error',error);socket.on('message',message);output.on('error',error);output.on('drain',drained);
 const copy=async()=>{for await(const line of reader){if(stopped)return;if(!line.trim())continue;await new Promise((resolve,reject)=>socket.send(line,reason=>reason?reject(reason):resolve()));}};
 try{await Promise.race([copy(),disconnected]);}
 finally{stopped=true;reader.close();socket.off('close',closed);socket.off('error',error);socket.off('message',message);output.off('error',error);output.off('drain',drained);await transport.close();}
}
module.exports={bridgeJsonLines};
