const net = require("node:net");
const {randomUUID} = require("node:crypto");
const MAX_FRAME=8*1024*1024;
class AppClient {
  constructor(callerId,{pipe=process.env.CODEX_APP_TOOLS_PIPE_PATH,callerHostId=process.env.CODEX_APP_TOOLS_CALLER_HOST_ID,timeoutMs=60000}={}) {this.callerId=callerId;this.pipe=pipe;this.callerHostId=callerHostId;this.timeoutMs=timeoutMs;this.nextId=0;}
  request(method,params,{timeoutMs=this.timeoutMs,signal}={}) {
    return new Promise((resolve,reject)=>{
      if(signal?.aborted)return reject(signal.reason||new Error("app_tools_cancelled"));
      if(!this.pipe)return reject(new Error("app_tools_pipe_unavailable"));
      const socket=net.createConnection(this.pipe);let bytes=Buffer.alloc(0),settled=false;
      const done=(error,result)=>{if(settled)return;settled=true;clearTimeout(timer);signal?.removeEventListener("abort",abort);socket.destroy();error?reject(error):resolve(result);};
      const abort=()=>done(signal.reason||new Error("app_tools_cancelled"));
      const timer=setTimeout(()=>done(new Error("app_tools_timeout")),Math.min(this.timeoutMs,timeoutMs));
      signal?.addEventListener("abort",abort,{once:true});
      socket.once("error",error=>done(error));
      socket.once("connect",()=>{
        const payload=Buffer.from(JSON.stringify({jsonrpc:"2.0",id:++this.nextId,method,params}));
        const frame=Buffer.alloc(4+payload.length);frame.writeUInt32LE(payload.length);payload.copy(frame,4);socket.write(frame);
      });
      socket.on("data",chunk=>{
        bytes=Buffer.concat([bytes,chunk]);if(bytes.length<4)return;
        const size=bytes.readUInt32LE();if(size>MAX_FRAME)return done(new Error("app_tools_frame_too_large"));
        if(bytes.length<size+4)return;
        try{const response=JSON.parse(bytes.subarray(4,size+4));done(response.error?new Error(response.error.message):null,response.result);}catch(error){done(error);}
      });
      socket.once("end",()=>{if(!socket.destroyed)done(new Error("app_tools_closed"));});
    });
  }
  async call(tool,args={},options={}) {
    if(tool!=="read_thread" && !this.turnId) {
      const context=await this.call("read_thread",{threadId:this.callerId,turnLimit:1,itemLimit:1,maxOutputCharsPerItem:0},options);
      this.turnId=context.turns?.[0]?.id;
      if(!this.turnId)throw new Error("caller_turn_unavailable");
    }
    const result=await this.request("tools/call",{namespace:"codex_app",tool,arguments:args,callerSource:"codex",threadId:this.callerId,...(this.callerHostId?{hostId:this.callerHostId}:{}),callId:"compact-"+randomUUID(),turnId:this.turnId||"compact-"+randomUUID()},options);
    if(!result.success)throw new Error(result.contentItems?.map(i=>i.text||"").join("\n")||"app_tool_failed");
    const data=JSON.parse(result.contentItems.find(i=>i.type==="inputText").text);
    if(tool==="read_thread" && args.threadId===this.callerId && data.turns?.[0]?.id)this.turnId=data.turns[0].id;
    return data;
  }
}
module.exports={AppClient};
if(require.main===module) {
  const [id,tool="read_thread",json]=process.argv.slice(2);
  new AppClient(id).call(tool,json?JSON.parse(json):{threadId:id,includeTurns:false}).then(result=>console.log(JSON.stringify(result)),error=>{console.error(error.message);process.exitCode=1;});
}
