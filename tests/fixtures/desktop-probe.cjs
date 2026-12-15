// Runs inside the diagnostic launcher Job, never the existing Desktop process.
const fs=require('node:fs'),path=require('node:path'),{spawn}=require('node:child_process');
const [executable,...args]=process.argv.slice(5);
const child=spawn(executable,args,{env:process.env,windowsHide:true,stdio:'ignore'});
child.once('spawn',()=>fs.writeFileSync(path.join(process.env.CODEX_HOME,'desktop-launched.json'),JSON.stringify({pid:child.pid,controllerPid:process.pid,executable,args})));
child.once('error',error=>{console.error(error.message);process.exit(1);});
child.once('close',code=>process.exit(code??1));
// Closing our controller releases the Job and stops only this diagnostic subtree.
process.stdin.resume();process.stdin.once('end',()=>process.exit(0));
