const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const os=require('node:os');
const {spawnSync}=require('node:child_process');
const {pluginRoot,packagingRoot}=require('./fixtures/distribution-layout.cjs');

test('installer owns an independent GTAM agent lifecycle',()=>{
 const installer=fs.readFileSync(path.join(packagingRoot,'Install.ps1'),'utf8');
 const uninstaller=fs.readFileSync(path.join(packagingRoot,'Uninstall.ps1'),'utf8');
 const helper=fs.readFileSync(path.join(pluginRoot,'scripts/standalone-agent.ps1'),'utf8');
 const agent=fs.readFileSync(path.join(pluginRoot,'bin/gtam-agent.cjs'),'utf8');
 const monitor=fs.readFileSync(path.join(pluginRoot,'bin/monitor.cjs'),'utf8');
 assert.match(installer,/standalone-agent.ps1/u); assert.match(installer,/-Action install/u); assert.match(installer,/GTAM_SKIP_STANDALONE/u);
 assert.match(uninstaller,/standalone-agent.ps1/u); assert.match(uninstaller,/-Action uninstall/u);
 assert.match(helper,/Register-ScheduledTask/u); assert.match(helper,/Start-ScheduledTask/u); assert.match(helper,/RestartCount 3/u); assert.match(helper,/GTAM-Agent/u);
 assert.match(installer,/-ConfigFile \$settingsFile/u);assert.match(helper,/--config-file/u);assert.match(helper,/standalone\.json/u);
 assert.match(installer,/-EntryDirectory \(Get-GtamEntryDirectory\)/u);
 assert.match(helper,/--entry-directory/u);
 assert.match(helper,/Get-OwnedProcess/u); assert.match(helper,/standalone.stop/u);
 assert.match(agent,/standalone-runtime.json/u); assert.match(agent,/runtimeChanged/u);
 assert.match(monitor,/delegateToStandalone/u); assert.match(monitor,/standalone-runtime.json/u);
 assert.doesNotMatch(helper,/Read-Host|SendKeys/u);
});

test('the logon task runs the packaged windowless Agent host with the installed runtime',()=>{
 const installer=fs.readFileSync(path.join(packagingRoot,'Install.ps1'),'utf8');
 const helper=fs.readFileSync(path.join(pluginRoot,'scripts/standalone-agent.ps1'),'utf8');
 assert.match(installer,/-AgentHost \(Join-Path \$PSScriptRoot 'GTAM-Agent\.exe'\)/u);
 assert.match(helper,/New-ScheduledTaskAction -Execute \$AgentHost -Argument/u);
 assert.doesNotMatch(helper,/New-ScheduledTaskAction -Execute \$NodePath/u);
});

test('installer allows Codex to stay open and relies on precise old-plugin drain checks',()=>{
 const installer=fs.readFileSync(path.join(packagingRoot,'Install.ps1'),'utf8');
 assert.doesNotMatch(installer,/Get-Process\s+-Name\s+ChatGPT/u);
 assert.ok(installer.indexOf('& $drainScript')<installer.lastIndexOf('foreach ($plugin in $previous)'));
 assert.match(installer,/if \(\$targetMarketplace\.Count -eq 0\)/u);
});

test('the standalone Agent starts from the installed MCP root so the runtime handoff can match',()=>{
 const installer=fs.readFileSync(path.join(packagingRoot,'Install.ps1'),'utf8');
 assert.match(installer,/\$installedRoot\s*=\s*\[System\.IO\.Path\]::GetFullPath\(\[string\]\$installed\.installedPath\)/u);
 assert.match(installer,/\$agentScript\s*=\s*Join-Path \$installedRoot 'scripts\\standalone-agent\.ps1'/u);
 assert.match(installer,/-AgentScript \(Join-Path \$installedRoot 'bin\\gtam-agent\.cjs'\)/u);
 assert.ok(installer.indexOf('$installed.installedPath')>installer.indexOf('$installed = Invoke-Codex'));
});

test('isolated uninstall skips the personal Agent and rejects an active previous Desktop', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gtam-uninstall-'));
  t.after(() => fs.rmSync(root, {recursive:true, force:true}));
  fs.copyFileSync(path.join(packagingRoot, 'Uninstall.ps1'), path.join(root, 'Uninstall.ps1'));
  const scripts = path.join(root, 'plugin', 'scripts');
  fs.mkdirSync(scripts, {recursive: true});
  fs.writeFileSync(path.join(scripts, 'standalone-agent.ps1'), "throw 'personal_agent_called'");
  fs.writeFileSync(path.join(scripts, 'native-control.ps1'), `
function Read-GtamInstallation {
  [pscustomobject]@{packageRoot=$env:TEST_GTAM_PACKAGE;codexHome=$env:TEST_GTAM_PACKAGE;dataRoot=$env:TEST_GTAM_PACKAGE;configFile='config';environment=@{desktopPath='previous.exe'}}
}
function Resolve-GtamEnvironment { @{nativePath='Invoke-TestCli';desktopPath='current.exe'} }
function Get-CimInstance { if ($env:TEST_GTAM_RUNNING) { @{ExecutablePath=$env:TEST_GTAM_RUNNING} } }
function Invoke-TestCli { $global:LASTEXITCODE=0 }
function Get-GtamEntryDirectory { $env:TEST_GTAM_PACKAGE }
function Invoke-GtamEntryLock($directory,$action) { & $action }
function Remove-GtamNativeEntry { Write-Output 'removed' }
`);
  function uninstall(running) {
    return spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(root, 'Uninstall.ps1')], {
      windowsHide:true, encoding:'utf8', env:{...process.env, TEST_GTAM_PACKAGE:root, TEST_GTAM_RUNNING:running, GTAM_SKIP_STANDALONE:'1'}
    });
  }
  const closed = uninstall('');
  assert.equal(closed.status, 0, closed.stderr);
  const previous = uninstall('previous.exe');
  assert.notEqual(previous.status, 0);
  assert.doesNotMatch(previous.stderr, /personal_agent_called/u);
});

test('Windows installer lifecycle scripts parse and the stop path is safe without agent state',t=>{
 const root=pluginRoot,data=fs.mkdtempSync(path.join(os.tmpdir(),'gtam-agent-stop-'));
 t.after(()=>fs.rmSync(data,{recursive:true,force:true}));
 for(const full of [path.join(pluginRoot,'scripts/standalone-agent.ps1'),path.join(packagingRoot,'Install.ps1'),path.join(packagingRoot,'Uninstall.ps1')]){
  const literal=full.replace(/'/gu,"''");
  const command="$tokens=$null;$errors=$null;[System.Management.Automation.Language.Parser]::ParseFile('"+literal+"',[ref]$tokens,[ref]$errors)|Out-Null;if($errors.Count){$errors|ForEach-Object{$_.Message};exit 1}";
  const parsed=spawnSync('powershell.exe',['-NoProfile','-Command',command],{cwd:root,encoding:'utf8',windowsHide:true});
  assert.equal(parsed.status,0,full+': '+parsed.stderr+parsed.stdout);
 }
 const helper=path.join(root,'scripts/standalone-agent.ps1'),taskName='GTAM-Agent-Stop-Test-'+path.basename(data),result=spawnSync('powershell.exe',['-NoProfile','-ExecutionPolicy','Bypass','-File',helper,'-Action','stop','-DataRoot',data,'-TaskName',taskName],{cwd:root,encoding:'utf8',windowsHide:true});
 assert.equal(result.status,0,result.stderr+result.stdout);
 assert.deepEqual(fs.readdirSync(data),[]);
});
