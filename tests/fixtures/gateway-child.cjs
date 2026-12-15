const {spawn}=require('node:child_process');
const child=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{windowsHide:true,stdio:'ignore'});
child.once('spawn',()=>process.stdout.write(JSON.stringify({pid:process.pid,descendantPid:child.pid})+String.fromCharCode(10)));
setInterval(()=>{},1000);
