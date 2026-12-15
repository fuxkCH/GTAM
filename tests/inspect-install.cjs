const {spawn}=require("node:child_process");
const readline=require("node:readline");
const fs=require("node:fs"),os=require("node:os"),path=require("node:path");
const root=fs.mkdtempSync(path.join(os.tmpdir(),"compact-inspection-"));
const settings=path.join(root,"config.json");fs.writeFileSync(settings,JSON.stringify({enabled:false}));
const child=spawn("codex.exe",["app-server","--stdio"],{windowsHide:true,stdio:["pipe","pipe","pipe"],env:{...process.env,COMPACT_TRIGGER_CONFIG:settings,COMPACT_TRIGGER_DATA:root}});
const requests=new Map();let id=0;
const input=readline.createInterface({input:child.stdout});
input.on("line",line=>{try{const message=JSON.parse(line);if(message.id!=null){const pending=requests.get(message.id);requests.delete(message.id);message.error?pending?.reject(new Error(message.error.message)):pending?.resolve(message.result);}}catch{}});
function request(method,params){return new Promise((resolve,reject)=>{const next=++id;requests.set(next,{resolve,reject});child.stdin.write(JSON.stringify({id:next,method,params})+"\n");});}
child.once("error",error=>{console.error(error.message);process.exitCode=1;});
const timer=setTimeout(()=>{child.kill();console.error("inspection timed out");process.exitCode=1;},15000);
(async()=>{
 await request("initialize",{clientInfo:{name:"compact_install_inspection",version:"0.3.0"},capabilities:{experimentalApi:true}});
 child.stdin.write(JSON.stringify({method:"initialized"})+"\n");
 if(process.argv.includes("--features")){console.log(JSON.stringify(await request("experimentalFeature/list",{limit:100})));return;}
 const result=await request("hooks/list",{cwds:[require("node:path").resolve(__dirname,"..")]});
 for(const entry of result.data)console.log(JSON.stringify({cwd:entry.cwd,hooks:entry.hooks.filter(h=>h.sourcePath?.includes("compact-on-trigger")),warnings:entry.warnings,errors:entry.errors}));
})().catch(error=>{console.error(error.message);process.exitCode=1;}).finally(()=>{clearTimeout(timer);child.stdin.end();child.kill();});
child.once("exit",()=>fs.rmSync(root,{recursive:true,force:true}));
