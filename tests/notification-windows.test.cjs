const test=require("node:test"),assert=require("node:assert/strict"),path=require("node:path"),{spawnSync}=require("node:child_process");
test("the Windows notification helper uses its own GTAM identity and disposes its tray icon",{timeout:15000},()=>{
 const payload=Buffer.from(JSON.stringify({title:"Compact 插件通知验收",message:"这是通知功能验收，不代表业务聊天答题通过或 Goal 恢复。",report:path.join(__dirname,"missing-report.html")}),"utf8").toString("base64");
 const started=Date.now();
 const result=spawnSync("powershell.exe",["-NoProfile","-NonInteractive","-STA","-ExecutionPolicy","Bypass","-WindowStyle","Hidden","-File",path.join(__dirname,"../windows/notify-result.ps1"),"-Payload",payload],{windowsHide:true,encoding:"utf8",timeout:12000});
 assert.equal(result.status,0,result.stderr+result.stdout);assert.deepEqual(JSON.parse(result.stdout),{requested:true,trayVisible:true,appId:"GTAM",durationSeconds:3});
 assert.ok(Date.now()-started>=3000,'the three-second notification timer must complete before exit');
});

test('runtime reports forward the configured notification timeout to the Windows helper',t=>{
 const fs=require('node:fs'),os=require('node:os');
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'GTAM-notification-duration-'));
 t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 const source=`
  const childProcess=require('node:child_process');
  const {EventEmitter}=require('node:events');
  const calls=[];
  childProcess.spawn=(command,args)=>{
   calls.push({command,args});
   const child=new EventEmitter();child.unref=()=>{};return child;
  };
  const {normaliseConfig}=require('./lib/config.cjs');
  const {createRuntime}=require('./lib/runtime.cjs');
  const settings=normaliseConfig({notificationDurationSeconds:7});
  createRuntime('notification-test',settings).deps.report({id:'source',status:'recovered',updatedAt:new Date().toISOString()},{});
  process.stdout.write(JSON.stringify(calls));
 `;
 const result=spawnSync(process.execPath,['-e',source],{cwd:path.resolve(__dirname,'..'),windowsHide:true,encoding:'utf8',timeout:10000,env:{...process.env,CODEX_HOME:root,COMPACT_TRIGGER_DATA:root}});
 assert.equal(result.status,0,result.stderr+result.stdout);
 const [call]=JSON.parse(result.stdout);
 assert.equal(call.command,'powershell.exe');
 assert.equal(call.args[call.args.indexOf('-DurationSeconds')+1],'7');
 const event=JSON.parse(Buffer.from(call.args[call.args.indexOf('-Payload')+1],'base64').toString('utf8'));
 assert.equal(event.durationSeconds,7);
});
