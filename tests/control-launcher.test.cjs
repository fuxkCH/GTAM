const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),os=require('node:os'),{spawn,execFileSync}=require('node:child_process'),readline=require('node:readline');
const source=path.resolve(__dirname,'../windows/control-launcher.cs'),parent=fs.realpathSync(os.tmpdir());
let root,executable;
test.before(()=>{
 root=fs.mkdtempSync(path.join(parent,'compact-launcher-tests-'));executable=path.join(root,'control-launcher.exe');
 const compiler=path.join(process.env.SystemRoot,'Microsoft.NET/Framework64/v4.0.30319/csc.exe');
 execFileSync(compiler,['/nologo','/target:exe','/reference:System.Web.Extensions.dll','/out:'+executable,source],{windowsHide:true});
});
test.after(()=>{if(root){assert.equal(path.dirname(fs.realpathSync(root)),parent);assert.equal(fs.lstatSync(root).isSymbolicLink(),false);fs.rmSync(root,{recursive:true,force:true});}});
function configured(values={}){fs.writeFileSync(path.join(root,'control-launcher.json'),JSON.stringify({nodePath:process.execPath,gatewayPath:path.resolve(__dirname,'../bin/control-gateway.cjs'),nativePath:process.execPath,startupTimeoutMs:15000,...values}));}
function launched(args,options={}){
 const child=spawn(executable,args,{windowsHide:true,stdio:['pipe','pipe','pipe'],...options}),stdout=[],stderr=[];
 child.stdout.on('data',bytes=>stdout.push(bytes));child.stderr.on('data',bytes=>stderr.push(bytes));
 const closed=new Promise((resolve,reject)=>{child.once('error',reject);child.once('close',(code,signal)=>resolve({code,signal,stdout:Buffer.concat(stdout),stderr:Buffer.concat(stderr)}));});
 return {child,closed};
}
async function bounded(promise){let timer;try{return await Promise.race([promise,new Promise((_,reject)=>timer=setTimeout(()=>reject(new Error('launcher_test_timeout')),15000))]);}finally{clearTimeout(timer);}}
test('missing launcher configuration fails without protocol output',async()=>{
 const run=launched([]);try{const result=await bounded(run.closed);assert.notEqual(result.code,0);assert.equal(result.stdout.length,0);assert.match(result.stderr.toString(),/control-launcher/);}finally{run.child.stdin.destroy();if(run.child.exitCode===null)run.child.kill();}
});
test('launcher preserves Unicode, empty and quoted arguments, raw streams and the native exit code',async()=>{
 configured();const slash=String.fromCharCode(92),args=[path.resolve(__dirname,'fixtures/native-echo.cjs'),'','a b','quote"value','C:'+slash+'trailing'+slash,'backslash'+slash+'"quote','中文','--'],input=Buffer.from([0,255,1,13,10,128,65]),run=launched(args);
 run.child.stdin.end(input);const result=await bounded(run.closed);assert.equal(result.code,17,result.stderr.toString());
 const separator=result.stdout.indexOf(0);assert.deepEqual(JSON.parse(result.stdout.subarray(0,separator).toString()),args.slice(1));assert.deepEqual(result.stdout.subarray(separator+1),input);assert.equal(result.stderr.toString(),'unicode diagnostic: 测试');
});
test('invalid configuration cannot launch the candidate gateway',async()=>{
 configured({startupTimeoutMs:0});const run=launched(['--version']);try{const result=await bounded(run.closed);assert.notEqual(result.code,0);assert.equal(result.stdout.length,0);assert.match(result.stderr.toString(),/startupTimeoutMs/);}finally{run.child.stdin.destroy();if(run.child.exitCode===null)run.child.kill();}
});
test('drive-relative file names are rejected even when the file exists on that drive',async()=>{
 configured({nodePath:path.parse(executable).root.slice(0,2)+path.basename(executable),startupTimeoutMs:0});const run=launched([],{cwd:root});try{const result=await bounded(run.closed);assert.notEqual(result.code,0);assert.equal(result.stdout.length,0);assert.match(result.stderr.toString(),/nodePath/);}finally{run.child.stdin.destroy();if(run.child.exitCode===null)run.child.kill();}
});
test('abrupt launcher termination kills only its job and all owned descendants',async()=>{
 configured({gatewayPath:path.resolve(__dirname,'fixtures/gateway-child.cjs')});
 const sentinel=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{windowsHide:true,stdio:'ignore'}),run=launched([]);let reader;
 try{
  reader=readline.createInterface({input:run.child.stdout});
  const owned=await bounded(new Promise((resolve,reject)=>{reader.once('line',line=>{try{resolve(JSON.parse(line));}catch(error){reject(error);}});run.child.once('exit',()=>reject(new Error('launcher_exited_before_probe')));}));
  process.kill(owned.pid,0);process.kill(owned.descendantPid,0);process.kill(sentinel.pid,0);
  run.child.kill();await bounded(run.closed);
  assert.throws(()=>process.kill(owned.pid,0));assert.throws(()=>process.kill(owned.descendantPid,0));assert.doesNotThrow(()=>process.kill(sentinel.pid,0));
 }finally{reader?.close();run.child.stdin.destroy();if(run.child.exitCode===null)run.child.kill();sentinel.kill();await new Promise(resolve=>sentinel.once('close',resolve));}
});

test('a direct Store launch resolves the registered CLI even when the original folder has gone', async t => {
 const script = 'Get-AppxPackage -Name OpenAI.Codex | Where-Object Status -eq Ok | Select-Object -ExpandProperty PackageFamilyName';
 const family = execFileSync('powershell.exe', ['-NoProfile', '-Command', script], {encoding:'utf8', windowsHide:true}).trim();
 if (!family || family.includes('\n')) return t.skip('requires one registered Codex package');
 configured({packageFamilyName:family,nativePath:path.join(root,'removed','app','resources','codex.exe')});
 const run = launched(['--version']);
 run.child.stdin.end();
 const result = await bounded(run.closed);
 assert.equal(result.code,0,result.stderr.toString());
 assert.match(result.stdout.toString(),/codex-cli /i);
});
