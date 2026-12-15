// Only used with a newly created isolated CODEX_HOME by gateway-roundtrip.cjs.
const fs=require('node:fs'),path=require('node:path'),readline=require('node:readline');
const {createControlHandoff}=require('../../lib/control-owner.cjs');
const home=fs.realpathSync(process.argv[2]),output=path.join(home,'owner-probe.json'),newline=String.fromCharCode(10);
async function observe(){
 let result;
 try{
  const receiver=JSON.parse(fs.readFileSync(path.join(home,'owner-probe-receiver.json'),'utf8'));
  const handoff=await createControlHandoff({home,timeoutMs:15000},receiver);
  const {serverPid,gatewayPid,directory}=handoff.owner;
  result={ok:true,pid:process.pid,serverPid,gatewayPid,directory,handoff};
 }catch(error){result={ok:false,pid:process.pid,error:error.message};}
 fs.writeFileSync(output,JSON.stringify(result));
}
let observation;
readline.createInterface({input:process.stdin,crlfDelay:Infinity}).on('line',async line=>{
 const request=JSON.parse(line);if(request.id==null)return;
 if(request.method==='tools/call'&&request.params?.name==='publish_owner'){
  try{await (observation??=observe());}catch(error){process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:request.id,error:{code:-32603,message:error.message}})+newline);return;}
 }
 const result=request.method==='initialize'?{protocolVersion:request.params.protocolVersion,capabilities:{tools:{}},serverInfo:{name:'compact_owner_probe',version:'0.10.0'}}:request.method==='tools/list'?{tools:[{name:'publish_owner',inputSchema:{type:'object',properties:{}}}]}:request.method==='tools/call'?{content:[{type:'text',text:'Owner probe recorded'}]}:{};
 process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:request.id,result})+newline);
});
