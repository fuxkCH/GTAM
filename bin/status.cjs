const fs=require("node:fs"),{spawn}=require("node:child_process");
const {dataRoot}=require("../lib/runtime.cjs"),{statusPaths,renderStatus}=require("../lib/recovery-status.cjs");
const {readJson}=require("../lib/recovery.cjs");
const files=statusPaths(dataRoot);
if(!fs.existsSync(files.html)){fs.mkdirSync(dataRoot,{recursive:true});fs.writeFileSync(files.html,renderStatus(readJson(files.json)?.entries||[]),"utf8");}
const child=spawn("explorer.exe",[files.html],{windowsHide:true,stdio:"ignore"});child.once("error",error=>{process.stderr.write(error.message+"\n");process.exitCode=1;});child.unref();
