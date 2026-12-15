const test=require("node:test"),assert=require("node:assert/strict"),path=require("node:path"),{spawnSync}=require("node:child_process");
test("the Windows notification helper creates and disposes a real tray notification",{timeout:15000},()=>{
 const payload=Buffer.from(JSON.stringify({title:"Compact 插件通知验收",message:"这是通知功能验收，不代表业务聊天答题通过或 Goal 恢复。",report:path.join(__dirname,"missing-report.html")}),"utf8").toString("base64");
 const result=spawnSync("powershell.exe",["-NoProfile","-NonInteractive","-STA","-ExecutionPolicy","Bypass","-WindowStyle","Hidden","-File",path.join(__dirname,"../windows/notify-result.ps1"),"-Payload",payload,"-DurationSeconds","1"],{windowsHide:true,encoding:"utf8",timeout:12000});
 assert.equal(result.status,0,result.stderr+result.stdout);assert.deepEqual(JSON.parse(result.stdout),{requested:true,trayVisible:true});
});
