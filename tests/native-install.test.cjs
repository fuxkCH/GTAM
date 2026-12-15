const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const os=require('node:os');
const {spawnSync}=require('node:child_process');
const helper=path.resolve(__dirname,'../scripts/native-control.ps1');
function fixture(t){
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'ni-'));
 t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 const desktop=path.join(root,'Codex','ChatGPT.exe'),native=path.join(root,'Codex','resources','codex.exe');
 fs.mkdirSync(path.dirname(native),{recursive:true});fs.writeFileSync(desktop,'desktop');fs.writeFileSync(native,'native');
 const profile=path.join(root,'existing profile');fs.mkdirSync(profile);fs.writeFileSync(path.join(profile,'Local State'),'existing login');
 function run(body,options={}){
  const script=path.join(root,'probe.ps1');
  const literal=value=>"'"+value.replaceAll("'","''")+"'";
  fs.writeFileSync(script,"$ErrorActionPreference='Stop'\n[Console]::OutputEncoding = New-Object Text.UTF8Encoding($false)\n. "+literal(helper)+"\nfunction Get-AppxPackage { @() }\nfunction Get-CimInstance { @() }\n"+body);
  return spawnSync('powershell.exe',['-NoProfile','-ExecutionPolicy','Bypass','-File',script],{windowsHide:true,encoding:'utf8',...options});
 }
 return {root,desktop,native,profile,run,literal:value=>"'"+value.replaceAll("'","''")+"'"};
}
test('discovery reuses an explicitly selected existing profile and supports a native CLI absent from PATH',t=>{
 const f=fixture(t),r=f.run('Resolve-GtamEnvironment -DesktopPath '+f.literal(f.desktop)+' -UserDataPath '+f.literal(f.profile)+' | ConvertTo-Json -Compress');
 assert.equal(r.status,0,r.stderr);const env=JSON.parse(r.stdout);assert.equal(env.desktopPath,f.desktop);assert.equal(env.nativePath,f.native);assert.equal(env.userDataPath,f.profile);assert.equal(env.allowNewProfile,false);
 assert.equal(fs.readFileSync(path.join(f.profile,'Local State'),'utf8'),'existing login');
});
test('a manually selected missing profile cannot silently create another desktop profile',t=>{
 const f=fixture(t),r=f.run('Resolve-GtamEnvironment -DesktopPath '+f.literal(f.desktop)+' -UserDataPath '+f.literal(path.join(f.root,'missing')));
 assert.notEqual(r.status,0);assert.match(r.stderr,/native_profile_unverified/u);
});
test('Store discovery follows a package upgrade while keeping the saved profile',t=>{
 const f=fixture(t),r=f.run(`function Get-GtamDesktopPackages { [pscustomobject]@{desktopPath=${f.literal(f.desktop)};nativePath=${f.literal(f.native)};nodePath=${f.literal(process.execPath)};packageFamilyName='Codex_family'} }
 $previous=[pscustomobject]@{desktopPath='C:/removed/ChatGPT.exe';packageFamilyName='Codex_family';userDataPath=${f.literal(f.profile)}}
 Resolve-GtamEnvironment -Previous $previous | ConvertTo-Json -Compress`);
 assert.equal(r.status,0,r.stderr);const env=JSON.parse(r.stdout);assert.equal(env.desktopPath,f.desktop);assert.equal(env.userDataPath,f.profile);
});
test('Store upgrade ignores unfinished installs and keeps the installer runtime when the old Codex folder is gone', t => {
  const f = fixture(t);
  const store = path.join(f.root, 'updated');
  const desktop = path.join(store, 'app', 'ChatGPT.exe');
  const native = path.join(store, 'app', 'resources', 'codex.exe');
  const node = path.join(store, 'app', 'resources', 'cua_node', 'bin', 'node.exe');
  fs.mkdirSync(path.dirname(node), {recursive: true});
  fs.copyFileSync(f.desktop, desktop);
  fs.copyFileSync(f.native, native);
  fs.writeFileSync(node, 'not a usable Node runtime');
  const paused = path.join(f.root, 'partial');
  fs.mkdirSync(path.join(paused, 'app', 'resources'), {recursive: true});
  fs.writeFileSync(path.join(paused, 'app', 'ChatGPT.exe'), '');
  fs.writeFileSync(path.join(paused, 'app', 'resources', 'codex.exe'), '');
  const previous = {desktopPath: path.join(f.root, 'old', 'ChatGPT.exe'), nodePath: process.execPath,
    packageFamilyName: 'Codex_family', userDataPath: f.profile};
  const result = f.run(`
    function Get-AppxPackage {
      [pscustomobject]@{InstallLocation=${f.literal(paused)};PackageFamilyName='Codex_family';Status='Paused'}
      [pscustomobject]@{InstallLocation=${f.literal(store)};PackageFamilyName='Codex_family';Status='Ok'}
    }
    $previous = ${f.literal(JSON.stringify(previous))} | ConvertFrom-Json
    Resolve-GtamEnvironment -Previous $previous | ConvertTo-Json -Compress`);
  assert.equal(result.status, 0, result.stderr);
  const current = JSON.parse(result.stdout);
  assert.equal(current.desktopPath, desktop);
  assert.equal(current.nativePath, native);
  assert.equal(current.nodePath, previous.nodePath);
  assert.equal(current.userDataPath, f.profile);
});

test('a running Desktop during a Store upgrade prompts restart on the first attempt and never starts another copy', t => {
  const f = fixture(t);
  const entry = path.join(f.root, 'entry');
  const prior = {desktopPath: path.join(f.root, 'old', 'ChatGPT.exe'), nodePath: process.execPath,
    packageFamilyName: 'Codex_family', userDataPath: f.profile};
  fs.mkdirSync(entry);
  const receipt = path.join(entry, 'installation.json');
  fs.writeFileSync(receipt, JSON.stringify({format: 1, pluginId: 'GTAM@gtam-local', environment: prior, state: 'started'}));
  const result = f.run(`
    function Get-GtamDesktopPackages {
      [pscustomobject]@{desktopPath=${f.literal(f.desktop)};nativePath=${f.literal(f.native)};nodePath=${f.literal(process.execPath)};packageFamilyName='Codex_family'}
    }
    function Assert-GtamInstalledSource {}
    function Get-GtamConnectionStatus { [pscustomobject]@{native=[pscustomobject]@{state='unavailable'}} }
    function Get-CimInstance { [pscustomobject]@{ExecutablePath=$script:activeDesktop} }
    foreach ($activeDesktop in @(${f.literal(f.desktop)}, ${f.literal(prior.desktopPath)})) {
      (Start-GtamEntry -EntryDirectory ${f.literal(entry)} -BeforeLaunch { throw 'Unexpected launch prompt' }).native.state
    }`);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.stdout.trim().split(/\r?\n/u), ['pending_restart', 'pending_restart']);
  assert.equal(JSON.parse(fs.readFileSync(receipt, 'utf8')).state, 'pending_restart');
});

test('two installed Desktop candidates require an explicit selection before any profile is created',t=>{
 const f=fixture(t),r=f.run(`function Get-GtamDesktopPackages { @([pscustomobject]@{desktopPath=${f.literal(f.desktop)};packageFamilyName='first'},[pscustomobject]@{desktopPath='C:/other/ChatGPT.exe';packageFamilyName='second'}) }
 Resolve-GtamEnvironment`);
 assert.notEqual(r.status,0);assert.match(r.stderr,/native_desktop_ambiguous/u);
});

test('an uninitialized default profile remains retryable before the first Desktop start',t=>{
 const f=fixture(t),saved={desktopPath:f.desktop,nativePath:f.native,nodePath:process.execPath,packageFamilyName:'',userDataPath:path.join(f.root,'new-profile'),allowNewProfile:true};
 const r=f.run('$saved='+f.literal(JSON.stringify(saved))+" | ConvertFrom-Json\nResolve-GtamEnvironment -Previous $saved | ConvertTo-Json -Compress");
 assert.equal(r.status,0,r.stderr);const env=JSON.parse(r.stdout);assert.equal(env.userDataPath,saved.userDataPath);assert.equal(env.allowNewProfile,true);assert.equal(fs.existsSync(saved.userDataPath),false);
});
test('discovery reads a running explicitly selected profile with the separated command-line argument',t=>{
 const f=fixture(t),r=f.run(`function Get-CimInstance { [pscustomobject]@{ExecutablePath=${f.literal(f.desktop)};CommandLine=${f.literal('ChatGPT.exe --user-data-dir "'+f.profile+'"')}} }
 Resolve-GtamEnvironment -DesktopPath ${f.literal(f.desktop)} | ConvertTo-Json -Compress`);
 assert.equal(r.status,0,r.stderr);assert.equal(JSON.parse(r.stdout).userDataPath,f.profile);
});
test('existing Codex links follow Store upgrades, are repaired after recreation, and restore on removal',t=>{
 const f=fixture(t),menu=path.join(f.root,'menu'),entry=path.join(f.root,'entry');
 const executable=version=>path.join(f.root,'WindowsApps','OpenAI.Codex_'+version+'_x64__2p2nqsd0c76g0','app','ChatGPT.exe');
 const old=executable('26.1.0.0'),current=executable('26.2.0.0'),next=executable('26.3.0.0');
 for(const file of [current,next]){fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,'Store');}
 for(const name of ['Desktop','Programs','User Pinned/TaskBar'])fs.mkdirSync(path.join(menu,name),{recursive:true});
 fs.mkdirSync(entry);
 const result=f.run(`
 $shell=New-Object -ComObject WScript.Shell
 $entry=${f.literal(entry)}
 $menu=$env:GTAM_NATIVE_SHORTCUT_ROOT
 $envInfo=[pscustomobject]@{desktopPath=${f.literal(current)};packageFamilyName='OpenAI.Codex_2p2nqsd0c76g0'}
 $shortcut=Get-GtamShortcutSpec $entry
 $links=@('Desktop/work.lnk','Programs/ChatGPT.lnk','User Pinned/TaskBar/other-name.lnk') | ForEach-Object { Join-Path $menu $_ }
 function Write-TestLink($file,$target,$arguments='') {
   $link=$shell.CreateShortcut($file)
   $link.TargetPath=$target
   $link.WorkingDirectory=Split-Path -Parent $target
   $link.Arguments=$arguments
   $link.Description='My shortcut'
   $link.Save()
 }
 foreach($file in $links){Write-TestLink $file ${f.literal(old)}}
 $app=Join-Path $menu 'Packaged.lnk'
 $explorer=Join-Path $env:SystemRoot 'explorer.exe'
 $appArgs='shell:AppsFolder\\OpenAI.Codex_2p2nqsd0c76g0!App'
 Write-TestLink $app $explorer $appArgs
 $custom=Join-Path $menu 'custom.lnk'
 $other=Join-Path $menu 'Codex.lnk'
 Write-TestLink $custom ${f.literal(current)} '--custom-profile'
 Write-TestLink $other ${f.literal(f.desktop)}
 $otherHash=Get-GtamSha256 $other
 Sync-GtamShortcuts $entry $envInfo
 if ($shell.CreateShortcut($app).Arguments -cne $shortcut.arguments) { throw 'apps_folder_link_unmanaged' }
 $count=@($links | Where-Object { $shell.CreateShortcut($_).Arguments -ceq $shortcut.arguments }).Count
 $envInfo.desktopPath=${f.literal(next)}
 Write-TestLink $links[1] ${f.literal(next)}
 Sync-GtamShortcuts $entry $envInfo
 Sync-GtamShortcuts $entry $envInfo
 $repaired=@($links | Where-Object { $shell.CreateShortcut($_).Arguments -ceq $shortcut.arguments }).Count
 Write-TestLink $links[2] ${f.literal(f.desktop)}
 Sync-GtamShortcuts $entry $envInfo -Restore
 if ($shell.CreateShortcut($app).Arguments -cne $appArgs -or $shell.CreateShortcut($app).TargetPath -ine $explorer) { throw 'apps_folder_link_not_restored' }
 @{replaced=$count;repaired=$repaired;restored=$shell.CreateShortcut($links[0]).TargetPath;updated=$shell.CreateShortcut($links[1]).TargetPath;
   userChanged=$shell.CreateShortcut($links[2]).TargetPath;other=$shell.CreateShortcut($other).TargetPath;customArgs=$shell.CreateShortcut($custom).Arguments;
   sameBytes=((Get-GtamSha256 $other) -eq $otherHash)} | ConvertTo-Json -Compress
 `,{env:{...process.env,GTAM_NATIVE_SHORTCUT_ROOT:menu}});
 assert.equal(result.status,0,result.stderr);
 const check=JSON.parse(result.stdout);
 assert.equal(check.replaced,3);assert.equal(check.repaired,3);
 assert.equal(check.restored,next);assert.equal(check.updated,next);
 assert.equal(check.userChanged,f.desktop);assert.equal(check.other,f.desktop);
 assert.equal(check.customArgs,'--custom-profile');assert.equal(check.sameBytes,true);
});
test('Store launch defaults track GTAM upgrades and respect user overrides and isolated installs',t=>{
 const f=fixture(t);
 const result=f.run(`
 $script:userCli='custom'
 function Get-GtamUserCli { return $script:userCli }
 function Set-GtamUserCli($Value) { $script:userCli=$Value }
 $first=Join-Path $env:TEMP 'first/control-launcher.exe'
 $second=Join-Path $env:TEMP 'second/control-launcher.exe'
 Set-GtamDefaultLauncher $first
 $script:userCli
 $script:userCli=$null
 Set-GtamDefaultLauncher $first
 if($script:userCli -eq $first){'owned'}
 Set-GtamDefaultLauncher $second $first
 if($script:userCli -eq $second){'upgraded'}
 $script:userCli='custom'
 Set-GtamDefaultLauncher $null $second
 $script:userCli
 $script:userCli=$second
 Set-GtamDefaultLauncher $null $second
 if(!$script:userCli){'removed'}
 $env:GTAM_SKIP_STANDALONE='1'
 Set-GtamDefaultLauncher $first
 if(!$script:userCli){'isolated'}
 `,{env:{...process.env,GTAM_NATIVE_SHORTCUT_ROOT:'',GTAM_NATIVE_ENTRY_ROOT:'',GTAM_SKIP_STANDALONE:''}});
 assert.equal(result.status,0,result.stderr);
 assert.deepEqual(result.stdout.trim().split(/\r?\n/u),['custom','owned','upgraded','custom','removed','isolated']);
});
test('native entry preserves the selected home, isolates its shortcut, and can remove only its own files',t=>{
 const f=fixture(t),entry=path.join(f.root,'entry'),menu=path.join(f.root,'menu'),pkg=path.join(f.root,'package'),installed=path.join(f.root,'cache');
 fs.mkdirSync(path.join(pkg,'plugin','scripts'),{recursive:true});fs.mkdirSync(installed);
 for(const file of ['Start-GTAM.ps1'])fs.writeFileSync(path.join(pkg,file),'fixture');
 fs.copyFileSync(helper,path.join(pkg,'plugin','scripts','native-control.ps1'));fs.writeFileSync(path.join(pkg,'control-launcher.exe'),'launcher');
 fs.writeFileSync(path.join(pkg,'plugin','scripts','verify-control-desktop.cjs'),'verifier');
 fs.writeFileSync(path.join(pkg,'SHA256SUMS.txt'),'frozen manifest');
 const env={desktopPath:f.desktop,nativePath:f.native,nodePath:process.execPath,userDataPath:f.profile,packageFamilyName:'',allowNewProfile:false};
 fs.mkdirSync(menu);
 const original=path.join(menu,'existing.lnk');
 const r=f.run(`$environment=${f.literal(JSON.stringify(env))} | ConvertFrom-Json
 $shell=New-Object -ComObject WScript.Shell
 $original=$shell.CreateShortcut(${f.literal(original)})
 $original.TargetPath=$environment.desktopPath
 $original.Save()
 function Get-CimInstance { @([pscustomobject]@{ExecutablePath=$environment.desktopPath}) }
 $firstReceipt=Install-GtamNativeEntry -PackageRoot ${f.literal(pkg)} -InstalledRoot ${f.literal(installed)} -Environment $environment -EntryDirectory ${f.literal(entry)} -ConfigFile ${f.literal(path.join(f.root,'settings.json'))} -DataRoot ${f.literal(path.join(f.root,'data'))} -CodexHome ${f.literal(path.join(f.root,'home'))}
 if($shell.CreateShortcut(${f.literal(original)}).Arguments -cne $firstReceipt.shortcut.arguments){throw 'existing_link_not_updated'}
 $firstState=$firstReceipt.state
 function Get-CimInstance { @() }
 $receipt=Install-GtamNativeEntry -PackageRoot ${f.literal(pkg)} -InstalledRoot ${f.literal(installed)} -Environment $environment -EntryDirectory ${f.literal(entry)} -ConfigFile ${f.literal(path.join(f.root,'settings.json'))} -DataRoot ${f.literal(path.join(f.root,'updated-data'))} -CodexHome ${f.literal(path.join(f.root,'home'))}
 $receipt | Add-Member -NotePropertyName initialState -NotePropertyValue $firstState
 $receipt | ConvertTo-Json -Depth 8 -Compress`,{env:{...process.env,GTAM_NATIVE_SHORTCUT_ROOT:menu}});
 assert.equal(r.status,0,r.stderr);const receipt=JSON.parse(r.stdout);assert.equal(receipt.codexHome,path.join(f.root,'home'));assert.equal(receipt.environment.userDataPath,f.profile);assert.equal(receipt.dataRoot,path.join(f.root,'updated-data'));assert.equal(receipt.initialState,'pending_restart');assert.equal(receipt.state,'ready_to_start');
 assert.ok(fs.existsSync(receipt.shortcutPath),JSON.stringify({receipt,files:fs.readdirSync(menu)}));assert.equal(fs.readdirSync(menu).length,2);assert.equal(JSON.parse(fs.readFileSync(path.join(entry,'installation.json'),'utf8')).pluginId,'GTAM@gtam-local');
 fs.writeFileSync(path.join(entry,'keep-user-file.txt'),'keep');
 const remove=f.run(`Remove-GtamNativeEntry -EntryDirectory ${f.literal(entry)} -PackageRoot ${f.literal(pkg)} -CodexHome ${f.literal(path.join(f.root,'home'))} | ConvertTo-Json -Compress`,{env:{...process.env,GTAM_NATIVE_SHORTCUT_ROOT:menu}});
 assert.equal(remove.status,0,remove.stderr);assert.equal(fs.existsSync(receipt.shortcutPath),false);
 const restored=f.run(`(New-Object -ComObject WScript.Shell).CreateShortcut(${f.literal(original)}).TargetPath`);
 assert.equal(restored.stdout.trim(),f.desktop);
 assert.equal(fs.readFileSync(path.join(entry,'keep-user-file.txt'),'utf8'),'keep');
});

test('the normal shortcut roots include Quick Launch and the user desktop', t => {
  const f = fixture(t);
  const result = f.run(`
    $roots = @(Get-GtamShortcutRoots)
    $quick = Join-Path $env:APPDATA 'Microsoft/Internet Explorer/Quick Launch'
    if ($quick -in $roots) { 'quick' }
    if ((Join-Path $quick 'User Pinned/TaskBar') -in $roots) { 'pinned' }
    if ([Environment]::GetFolderPath('DesktopDirectory') -in $roots) { 'desktop' }
  `, {env: {...process.env, GTAM_NATIVE_ENTRY_ROOT:'', GTAM_NATIVE_SHORTCUT_ROOT:'', GTAM_SKIP_STANDALONE:''}});
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.stdout.trim().split(/\r?\n/u), ['quick','pinned','desktop']);
});

test('repair uses the registered package family and never adopts an unrelated replacement', t => {
  const f = fixture(t);
  const result = f.run(`
    function Get-GtamDesktopPackages {
      [pscustomobject]@{desktopPath=${f.literal(f.desktop)}; nativePath=${f.literal(f.native)}; nodePath=${f.literal(process.execPath)}; packageFamilyName='Other_family'}
    }
    $prior=[pscustomobject]@{desktopPath='C:/removed/ChatGPT.exe';packageFamilyName='Codex_family';userDataPath=${f.literal(f.profile)}}
    Resolve-GtamEnvironment -Previous $prior
  `);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /native_desktop_unavailable/u);
});

test('a timed out status check on the same running Desktop preserves the startup receipt', t => {
 const f = fixture(t);
 const entry = path.join(f.root, 'entry');
 fs.mkdirSync(entry);
 const receipt = path.join(entry, 'installation.json');
 const environment = {desktopPath:f.desktop,nativePath:f.native,nodePath:process.execPath,userDataPath:f.profile};
 fs.writeFileSync(receipt, JSON.stringify({format:1,pluginId:'GTAM@gtam-local',environment,state:'started'}));
 const result = f.run(`
  function Assert-GtamInstalledSource {}
  function Resolve-GtamEnvironment { param($Previous) $Previous }
  function Get-GtamConnectionStatus { [pscustomobject]@{native=[pscustomobject]@{state='unavailable';reason='desktop_process_timeout'}} }
  function Get-CimInstance { [pscustomobject]@{ExecutablePath=${f.literal(f.desktop)}} }
  (Start-GtamEntry -EntryDirectory ${f.literal(entry)}).native.state`);
 assert.equal(result.status, 0, result.stderr);
 assert.equal(result.stdout.trim(), 'unavailable');
 assert.equal(JSON.parse(fs.readFileSync(receipt)).state, 'started');
});
