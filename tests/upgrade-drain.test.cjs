const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path'),{spawn,spawnSync}=require('node:child_process'),{once}=require('node:events');
const crypto=require('node:crypto'),{taskFile,createTask,writeTask}=require('../lib/task-state.cjs');
const {inspectOwner}=require('../lib/control-owner.cjs');
const script=path.resolve(__dirname,'../scripts/upgrade-drain.ps1');
function fixture(t){const parent=fs.realpathSync(os.tmpdir()),root=fs.mkdtempSync(path.join(parent,'gtam-upgrade-drain-')),data=path.join(root,'data'),config=path.join(root,'config.json');fs.mkdirSync(data);fs.writeFileSync(config,JSON.stringify({enabled:true})+'\n');t.after(()=>{assert.equal(path.dirname(fs.realpathSync(root)),parent);assert.equal(fs.lstatSync(root).isSymbolicLink(),false);fs.rmSync(root,{recursive:true,force:true});});return {root,data,config};}
function quote(value){return `'${String(value).replace(/'/g,"''")}'`;}
function invoke(f,extra=[]){const command=`$ErrorActionPreference='Stop'; try { & ${quote(script)} -DataRoot ${quote(f.data)} -ConfigFile ${quote(f.config)} -SourceVersion ${quote(f.source||'0.12.0')} -TargetVersion ${quote(f.target||'0.13.0')} ${extra.join(' ')} } catch { [Console]::Error.WriteLine($_.ScriptStackTrace); [Console]::Error.WriteLine($_.Exception.Message); exit 1 }`;return spawnSync('powershell.exe',['-NoProfile','-ExecutionPolicy','Bypass','-Command',command],{encoding:'utf8',windowsHide:true,timeout:10000});}
test('upgrade drain refuses an active monitor, a live lease owner and unknown lease state',async t=>{
 const f=fixture(t),ownerResult=await inspectOwner(process.pid,undefined,10000);assert.equal(ownerResult.ok,true);fs.writeFileSync(path.join(f.data,'monitor.json'),JSON.stringify({running:true,pid:process.pid,monitorVersion:'0.12.0',startedAt:ownerResult.chain[0].createdAt}));
 let result=invoke(f,['-CheckOnly']);assert.notEqual(result.status,0);assert.match(result.stderr+result.stdout,/upgrade_drain_monitor_active/);
 fs.rmSync(path.join(f.data,'monitor.json'));fs.mkdirSync(path.join(f.data,'leases'));
 fs.writeFileSync(path.join(f.data,'leases','live.json'),JSON.stringify({owner:ownerResult.chain[0],writerVersion:'0.12.0',nonce:'live'}));
 result=invoke(f,['-CheckOnly']);assert.notEqual(result.status,0);assert.match(result.stderr+result.stdout,/upgrade_drain_active_lease/);
 fs.writeFileSync(path.join(f.data,'leases','live.json'),'not-json');result=invoke(f,['-CheckOnly']);assert.notEqual(result.status,0);assert.match(result.stderr+result.stdout,/upgrade_drain_lease_unknown/);
});
test('upgrade drain detects a live Hook entrypoint from the old plugin root',async t=>{
 const f=fixture(t),oldRoot=path.join(f.root,'old-plugin'),hooks=path.join(oldRoot,'hooks'),workerFile=path.join(hooks,'stop.ps1');fs.mkdirSync(hooks,{recursive:true});fs.writeFileSync(workerFile,'Start-Sleep -Seconds 30\n');
 const child=spawn('powershell.exe',['-NoProfile','-ExecutionPolicy','Bypass','-File',workerFile],{windowsHide:true,stdio:'ignore'});t.after(()=>{if(child.exitCode===null)child.kill();});await once(child,'spawn');
 const owner=await inspectOwner(child.pid,undefined,10000);assert.equal(owner.ok,true);const result=invoke(f,['-CheckOnly','-PreviousPluginRoot',quote(oldRoot)]);
 assert.notEqual(result.status,0);assert.match(result.stderr+result.stdout,/upgrade_drain_hook_or_monitor_active/);
});
test('upgrade snapshot archives exact config and task bytes only after all writers drain',t=>{
 const f=fixture(t),tasks=path.join(f.data,'tasks');fs.mkdirSync(tasks);const task=path.join(tasks,'pending.json'),taskBytes=Buffer.from('{\"phase\":\"command_pending\"}\n');fs.writeFileSync(task,taskBytes);
 const configBefore=fs.readFileSync(f.config),taskBefore=fs.readFileSync(task),result=invoke(f,['-CreateSnapshot']);
 assert.equal(result.status,0,result.stderr);const packet=JSON.parse(result.stdout.trim());assert.equal(packet.ready,true);assert.equal(packet.sourceVersion,'0.12.0');assert.equal(packet.targetVersion,'0.13.0');assert.ok(fs.existsSync(packet.snapshot));assert.ok(packet.entries.includes('config/config.json'));assert.ok(packet.entries.includes('data/tasks/pending.json'));
 assert.deepEqual(fs.readFileSync(f.config),configBefore);assert.deepEqual(fs.readFileSync(task),taskBefore);assert.ok(fs.statSync(packet.snapshot).size>0);
 const audit=spawnSync('powershell.exe',['-NoProfile','-Command',"Add-Type -AssemblyName System.IO.Compression.FileSystem; $zip=[IO.Compression.ZipFile]::OpenRead("+quote(packet.snapshot)+"); try { $output=@{}; foreach($entry in $zip.Entries) { $stream=$entry.Open(); $memory=New-Object IO.MemoryStream; try {$stream.CopyTo($memory); $output[$entry.FullName]=[Convert]::ToBase64String($memory.ToArray())} finally {$memory.Dispose(); $stream.Dispose()} }; $output | ConvertTo-Json -Compress } finally {$zip.Dispose()}"],{windowsHide:true,encoding:'utf8',timeout:10000});
 assert.equal(audit.status,0,audit.stderr);const contents=JSON.parse(audit.stdout.trim());assert.equal(contents['config/config.json'],configBefore.toString('base64'));assert.equal(contents['data/tasks/pending.json'],taskBefore.toString('base64'));assert.ok(contents['snapshot.json']);
});
test('an unrelated sibling directory does not count as an old plugin entrypoint',async t=>{
 const f=fixture(t),oldRoot=path.join(f.root,'old-plugin'),sibling=oldRoot+'-archive';fs.mkdirSync(sibling);const workerFile=path.join(sibling,'other.ps1');fs.writeFileSync(workerFile,'Start-Sleep -Seconds 30\n');
 const child=spawn('powershell.exe',['-NoProfile','-ExecutionPolicy','Bypass','-File',workerFile],{windowsHide:true,stdio:'ignore'});t.after(()=>{if(child.exitCode===null)child.kill();});await once(child,'spawn');assert.equal((await inspectOwner(child.pid,undefined,10000)).ok,true);
 const result=invoke(f,['-CheckOnly','-PreviousPluginRoot',quote(oldRoot)]);assert.equal(result.status,0,result.stderr);assert.equal(JSON.parse(result.stdout.trim()).ready,true);
});
test('live legacy desktop and settings locks block upgrades while damaged locks remain unknown',t=>{
 const f=fixture(t);
 for(const lock of [path.join(f.data,'desktop.lock'),f.config+'.settings.lock']){fs.writeFileSync(lock,JSON.stringify({pid:process.pid}));let result=invoke(f,['-CheckOnly']);assert.notEqual(result.status,0);assert.match(result.stderr+result.stdout,/upgrade_drain_active_lock/);fs.writeFileSync(lock,'{}');result=invoke(f,['-CheckOnly']);assert.notEqual(result.status,0);assert.match(result.stderr+result.stdout,/upgrade_drain_lock_unknown/);fs.unlinkSync(lock);}
});
test('a linked state directory is preserved and cannot be pulled into the compressed snapshot',t=>{
 const f=fixture(t),outside=path.join(f.root,'outside'),tasks=path.join(f.data,'tasks'),link=path.join(tasks,'linked');fs.mkdirSync(outside);fs.mkdirSync(tasks);fs.writeFileSync(path.join(outside,'keep.txt'),'unrelated');fs.symlinkSync(outside,link,'junction');
 try { const result=invoke(f,['-CreateSnapshot']);assert.notEqual(result.status,0);assert.match(result.stderr+result.stdout,/upgrade_drain_state_unknown/);assert.equal(fs.readFileSync(path.join(outside,'keep.txt'),'utf8'),'unrelated');assert.deepEqual(fs.readdirSync(path.join(f.data,'upgrade-snapshots')),[]); } finally { fs.rmdirSync(link); }
});
test('a downgrade snapshots and converts an untouched retry without removing its task',t=>{
 const f=fixture(t);f.source='0.13.0';f.target='0.12.0';const id='rollback-chat',turn='original-turn',file=taskFile(f.data,id+'\n'+turn);
 writeTask(file,createTask({jobKind:'exception_recovery',jobKey:id+'\n'+turn,sourceThreadId:id,interruptionId:turn,phase:'waiting_retry'}));const before=fs.readFileSync(file),result=invoke(f,['-CreateSnapshot']);assert.equal(result.status,0,result.stderr);const packet=JSON.parse(result.stdout.trim());assert.equal(packet.downgradeConvertedCount,1);assert.ok(fs.existsSync(packet.snapshot));assert.deepEqual(fs.readFileSync(file),before);
 const pending=path.join(f.data,'pending',crypto.createHash('sha256').update(id).digest('hex')+'.json');assert.deepEqual(JSON.parse(fs.readFileSync(pending,'utf8')),{id,stop:true,turnId:turn});
});
test('a downgrade refuses unknown tasks and sent-command or pause ownership instead of losing evidence',t=>{
 const f=fixture(t),file=taskFile(f.data,'chat\nturn');f.source='0.13.0';f.target='0.12.0';
 for(const patch of [{phase:'command_pending',commandReceipt:{commandAttempted:true}},{phase:'paused_owned',pauseReceipt:{owner:'gtam'}},{phase:'waiting_retry',attemptIndex:1}]){
  writeTask(file,createTask({jobKind:'exception_recovery',jobKey:'chat\nturn',sourceThreadId:'chat',interruptionId:'turn',...patch}));const before=fs.readFileSync(file);
  const command=invoke(f,['-CheckOnly']);assert.notEqual(command.status,0);assert.match(command.stderr+command.stdout,/upgrade_drain_downgrade_task_not_convertible/);assert.deepEqual(fs.readFileSync(file),before);
 }
 fs.writeFileSync(file,'not-json');const unknown=invoke(f,['-CheckOnly']);assert.notEqual(unknown.status,0);assert.match(unknown.stderr+unknown.stdout,/upgrade_drain_downgrade_task_unknown/);
});
