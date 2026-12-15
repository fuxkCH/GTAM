const fs=require('node:fs'),path=require('node:path'),os=require('node:os');
const pluginRoot=process.env.GTAM_ENTRY_PLUGIN_ROOT||path.resolve(__dirname,'..');
const {isControlDirectory,inspectOwner,findControlOwner}=require(path.join(pluginRoot,'lib/control-owner.cjs'));
const {connectControl}=require(path.join(pluginRoot,'lib/control-client.cjs'));
const {sameOwner}=require(path.join(pluginRoot,'lib/task-state.cjs'));
const samePath=(a,b)=>typeof a==='string'&&typeof b==='string'&&path.resolve(a).toLowerCase()===path.resolve(b).toLowerCase();
function markers(parent){
 return fs.readdirSync(parent).filter(isControlDirectory).flatMap(name=>{
  try{return [JSON.parse(fs.readFileSync(path.join(parent,name,'owner.json'),'utf8'))];}catch{return [];}
 });
}
async function verifyDesktop(settings,{inspect=inspectOwner,find=findControlOwner,connect=connectControl,markers:readMarkers=markers}={}){
 const {desktop,launcherPath,nativePath,home,timeoutMs}=settings,parent=settings.parent||os.tmpdir();
 const current=await inspect(desktop.pid,undefined,timeoutMs);
 if(!sameOwner(desktop,current.chain?.[0]))throw Error('desktop_entry_identity_changed');
 const candidates=[];
 for(const marker of readMarkers(parent)){
  const control=marker?.control;
  if(!samePath(control?.home,home)||!samePath(control?.server?.executable,nativePath))continue;
  let actual;try{actual=await inspect(control.server.pid,undefined,timeoutMs);}catch{continue;}
  const [server,gateway,launcher]=actual.chain||[];
  if(!sameOwner(control.server,server)||!sameOwner(control.gateway,gateway)||!samePath(launcher?.executable,launcherPath)||gateway.parentPid!==launcher.pid||!actual.chain.some(process=>sameOwner(desktop,process)))continue;
  const owner=await find({home,parent,pid:server.pid,timeoutMs});
  if(owner.serverPid===server.pid&&owner.gatewayPid===gateway.pid&&samePath(owner.executable,nativePath))candidates.push(owner);
 }
 if(candidates.length!==1)throw Error(candidates.length?'control_owner_not_unique':'control_owner_unavailable');
 const owner=candidates[0],client=await connect({...owner,timeoutMs});
 try{
  const loaded=await client.request('thread/loaded/list',{});
  if(!Array.isArray(loaded?.data))throw Error('control_loaded_list_invalid');
  const final=await find({home,parent,pid:owner.serverPid,timeoutMs});
  if(['serverPid','gatewayPid','nonce','socketPath','executable'].some(key=>owner[key]!==final[key]))throw Error('desktop_entry_owner_changed');
  const after=await inspect(desktop.pid,undefined,timeoutMs);
  if(!sameOwner(desktop,after.chain?.[0]))throw Error('desktop_entry_identity_changed');
  return {desktop,owner,nativeOwnerVerified:true};
 }finally{await client.close();}
}
module.exports={verifyDesktop};
if(require.main===module){
 let input='';process.stdin.setEncoding('utf8');process.stdin.on('data',chunk=>input+=chunk);
 process.stdin.on('end',async()=>{
  try{console.log(JSON.stringify(await verifyDesktop(JSON.parse(input))));}
  catch(error){console.log(JSON.stringify({nativeOwnerVerified:false,reason:error.message}));process.exitCode=1;}
 });
}
