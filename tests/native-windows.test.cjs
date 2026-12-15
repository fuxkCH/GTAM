const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path'),{spawn,spawnSync}=require('node:child_process');
const shell='powershell.exe',args=['-NoProfile','-ExecutionPolicy','Bypass','-File'];
test('production Windows UIA selectors and exact Goal confirmation pass native regressions',()=>{
 const result=spawnSync(shell,[...args,path.join(__dirname,'test-native-ui.ps1')],{windowsHide:true,encoding:'utf8',timeout:20000});assert.equal(result.status,0,result.stderr+result.stdout);
});
test('production composer and main-to-target readiness selectors pass native regressions',()=>{
 const result=spawnSync(shell,[...args,path.join(__dirname,'test-composer.ps1')],{windowsHide:true,encoding:'utf8',timeout:15000});assert.equal(result.status,0,result.stderr+result.stdout);
});
test('Windows InvokePattern works from the background and invokes only the scoped test button',async t=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'compact-native-ui-')),record=path.join(root,'window.json');
 const host=spawn(shell,[...args,path.join(__dirname,'fixtures/native-ui-window.ps1'),'-Record',record],{windowsHide:true,stdio:['ignore','ignore','pipe']});let stderr='';host.stderr.on('data',data=>stderr+=data);
 const ended=new Promise(resolve=>host.once('close',resolve));
 t.after(async()=>{host.kill();await ended;fs.rmSync(root,{recursive:true,force:true});});
 await new Promise((resolve,reject)=>{
  let timer;const check=()=>{if(fs.existsSync(record)){clearTimeout(timer);watcher.close();resolve();}};
  const watcher=fs.watch(root,check);timer=setTimeout(()=>{watcher.close();reject(new Error('native_window_timeout: '+stderr));},10000);check();
 });
 const info=JSON.parse(fs.readFileSync(record,'utf8'));
 const result=spawnSync(shell,[...args,path.join(__dirname,'test-native-ui.ps1'),'-Window',String(info.window),'-DocumentHandle',String(info.document)],{windowsHide:true,encoding:'utf8',timeout:15000});assert.equal(result.status,0,result.stderr+result.stdout);
 const proof=JSON.parse(result.stdout);assert.equal(proof.background,true);assert.ok(proof.foregroundUnchanged||proof.providerActivatedTarget);
 const after=JSON.parse(fs.readFileSync(record,'utf8'));assert.equal(after.invoked,true);assert.equal(after.outsideInvoked,false);
});
