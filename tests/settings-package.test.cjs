const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),os=require('node:os'),zlib=require('node:zlib'),{execFileSync,spawnSync}=require('node:child_process');
function zipEntries(file){
 const bytes=fs.readFileSync(file),end=bytes.lastIndexOf(Buffer.from('504b0506','hex')),entries=new Map();let cursor=bytes.readUInt32LE(end+16);
 for(let index=0;index<bytes.readUInt16LE(end+10);index++){assert.equal(bytes.readUInt32LE(cursor),0x02014b50);const size=bytes.readUInt32LE(cursor+20),nameSize=bytes.readUInt16LE(cursor+28),extraSize=bytes.readUInt16LE(cursor+30),commentSize=bytes.readUInt16LE(cursor+32),local=bytes.readUInt32LE(cursor+42),offset=local+30+bytes.readUInt16LE(local+26)+bytes.readUInt16LE(local+28),payload=bytes.subarray(offset,offset+size);entries.set(bytes.subarray(cursor+46,cursor+46+nameSize).toString('utf8'),bytes.readUInt16LE(cursor+10)===8?zlib.inflateRawSync(payload):payload);cursor+=46+nameSize+extraSize+commentSize;}
 return entries;
}
function fixture(t){
 const parent=fs.realpathSync(os.tmpdir()),root=fs.mkdtempSync(path.join(parent,'compact-settings-package-'));t.after(()=>{assert.equal(path.dirname(fs.realpathSync(root)),parent);assert.equal(fs.lstatSync(root).isSymbolicLink(),false);fs.rmSync(root,{recursive:true,force:true});});
 for(const dir of ['scripts','.codex-plugin','packaging','windows'])fs.mkdirSync(path.join(root,dir));
 fs.copyFileSync(path.resolve(__dirname,'../scripts/package.ps1'),path.join(root,'scripts/package.ps1'));fs.writeFileSync(path.join(root,'.codex-plugin/plugin.json'),JSON.stringify({version:'0.0.1'}));
 const agentHost=path.resolve(__dirname,'../windows/agent-host.cs');
 fs.copyFileSync(agentHost,path.join(root,'windows/agent-host.cs'));
 fs.writeFileSync(path.join(root,'scripts/build-control-launcher.ps1'),`param([string]$OutputDirectory,[switch]$BinaryOnly)\n[void][IO.Directory]::CreateDirectory($OutputDirectory)\n$exe=Join-Path $OutputDirectory 'control-launcher.exe'\n[IO.File]::WriteAllBytes($exe,[byte[]](1,2,3,4))\n@{executable=$exe;binaryOnly=$BinaryOnly.IsPresent}|ConvertTo-Json -Compress`);
 for(const file of ['Install.ps1','Uninstall.ps1','Start-GTAM.ps1','启动Codex（GTAM）.cmd','检查原生连接.cmd','查看恢复状态.cmd','插件参数设置.cmd','marketplace.json'])fs.writeFileSync(path.join(root,'packaging',file),'fixture');
 fs.writeFileSync(path.join(root,'config.json'),JSON.stringify({triggerPatterns:['TEST_COMPACT_PRIVATE'],goalTest:{expectedAnswer:'private-answer'}}));
 const template=Buffer.from(JSON.stringify({triggerPatterns:['public-rule'],goalTest:{expectedAnswer:'public-answer'}})+'\n');fs.writeFileSync(path.join(root,'config.defaults.json'),template);
 const localOnly=["README.md","RoadMap.md","AGENTS.md","docs/design/local-prototype.html","docs/implementation/local-plan.md","docs/requirements/local-requirement.md","tests/research/local-probe.ps1","tests/prototype-review.test.cjs","tests/settings-package.test.cjs","tests/windows-installer.test.cjs","tests/test-installer.py","scripts/build-installer.py","scripts/生成安装器.bat"];for(const file of localOnly){const target=path.join(root,file);fs.mkdirSync(path.dirname(target),{recursive:true});fs.writeFileSync(target,"private-local-sentinel");}
 fs.copyFileSync(path.resolve(__dirname,"../packaging/安装说明-分发版.md"),path.join(root,"packaging/安装说明-分发版.md"));
 const run=(command,args)=>execFileSync(command,args,{cwd:root,encoding:'utf8',windowsHide:true,stdio:['ignore','pipe','pipe']});run('git',['init','--quiet']);run('git',['add','.']);
 return {root,template,build:()=>JSON.parse(run('powershell.exe',['-NoProfile','-ExecutionPolicy','Bypass','-File',path.join(root,'scripts/package.ps1'),'-OutputDirectory',path.join(root,'out')]))};
}
test('the packaged Agent host is a Windows GUI application that propagates the worker exit code',t=>{
 const f=fixture(t),entries=zipEntries(f.build().package);
 const image=entries.get('GTAM-Agent.exe');
 assert.ok(image,'missing GTAM-Agent.exe in the distribution');
 // PE optional header Subsystem is 2 for a Windows GUI application.
 const pe=image.readUInt32LE(0x3c);
 assert.equal(image.readUInt16LE(pe+24+68),2);
 const host=path.join(f.root,'GTAM-Agent.exe');
 fs.writeFileSync(host,image);
 const folder=path.join(f.root,'安装 测试');
 fs.mkdirSync(folder);
 const script=path.join(folder,'gtam-agent.cjs');
 const config=path.join(folder,'settings & config.json');
 fs.writeFileSync(script,"require('fs').writeFileSync(process.argv[5],JSON.stringify(process.argv.slice(2)));process.exitCode=17;");
 const args=['--data-root',folder+path.sep,'--config-file',config,'--entry-directory',folder+path.sep];
 const child=spawnSync(host,[process.execPath,script,...args],{windowsHide:true,timeout:10000});
 assert.ifError(child.error);
 assert.equal(child.status,17);
 assert.deepEqual(JSON.parse(fs.readFileSync(config,'utf8')),args);
});
test('distribution uses the checked-in default template even when personal settings contain private test rules',t=>{
 const f=fixture(t),before=fs.readFileSync(path.join(f.root,'config.json')),built=f.build(),entries=zipEntries(built.package);assert.equal(path.basename(built.package),'GTAM-0.0.1-windows.zip');assert.deepEqual(entries.get('plugin/config.json'),f.template);assert.deepEqual(entries.get('plugin/config.defaults.json'),f.template);assert.ok(entries.has('插件参数设置.cmd'));assert.ok(entries.has('Start-GTAM.ps1'));assert.ok(entries.has('启动Codex（GTAM）.cmd'));assert.ok(entries.has('检查原生连接.cmd'));assert.match(entries.get('安装说明.md').toString(),/GTAM Windows 安装与控制检查/u);assert.deepEqual(entries.get('control-launcher.exe'),Buffer.from([1,2,3,4]));assert.deepEqual(fs.readFileSync(path.join(f.root,'config.json')),before);assert.ok(!entries.get('plugin/config.json').includes(Buffer.from('private-answer')));
});
test("distribution excludes local-only project records and research probes",t=>{
 const f=fixture(t),built=f.build(),entries=zipEntries(built.package),leaked=[...entries.keys()].filter(name=>/^plugin\/(?:README\.md|RoadMap\.md|AGENTS\.md|docs\/|tests\/research\/|tests\/prototype-review\.test\.cjs$)/u.test(name));assert.deepEqual(leaked,[]);for(const bytes of entries.values())assert.ok(!bytes.includes(Buffer.from("private-local-sentinel")));
});
test('temporary acceptance rules in the distribution template are still rejected',t=>{const f=fixture(t);fs.writeFileSync(path.join(f.root,'config.defaults.json'),JSON.stringify({triggerPatterns:['TEST_COMPACT_RELEASE']}));assert.throws(f.build);assert.equal(fs.existsSync(path.join(f.root,'out/GTAM-0.0.1-windows.zip')),false);});
test('a personal configuration excluded from Git does not remove the packaged default config',t=>{const f=fixture(t);execFileSync('git',['rm','--cached','config.json'],{cwd:f.root,windowsHide:true,stdio:'pipe'});const built=f.build(),entries=zipEntries(built.package);assert.deepEqual(entries.get('plugin/config.json'),f.template);assert.ok(!entries.get('plugin/config.json').includes(Buffer.from('private-answer')));});

test('double-click build rejects a damaged offline runtime without publishing a release', t => {
  const {root} = fixture(t);
  const scripts = path.join(root, '构建 脚本');
  fs.mkdirSync(scripts);
  const batch = path.join(scripts, '生成安装器.bat');
  const source = fs.readFileSync(path.resolve(__dirname, '../scripts/生成安装器.bat'), 'utf8');
  // Simulate Git checkout with core.autocrlf=false.
  fs.writeFileSync(batch, source.replaceAll('\r\n', '\n'));
  fs.copyFileSync(path.resolve(__dirname, '../scripts/build-installer.py'), path.join(scripts, 'build-installer.py'));
  const builder = fs.readFileSync(path.join(scripts, 'build-installer.py'), 'utf8');
  const version = builder.match(/^NODE_VERSION = "([\d.]+)"/m)[1];
  const runtime = 'node-v' + version + '-win-x64.zip';
  fs.writeFileSync(path.join(root, runtime), 'damaged');
  const result = spawnSync('cmd.exe', ['/d', '/c', batch], {
    cwd: path.dirname(root), input: '\n', encoding: 'utf8', windowsHide: true, timeout: 30000
  });
  assert.ifError(result.error);
  assert.equal(result.status, 1);
  assert.match(result.stdout + result.stderr, /Node\.js.*SHA-256/);
  assert.equal(fs.existsSync(path.join(root, 'dist/release/GTAM-0.0.1-windows-x64')), false);
});
