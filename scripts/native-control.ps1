Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

function Get-GtamDesktopPackages {
    $packages = @()
    if (-not (Get-Command Get-AppxPackage -ErrorAction SilentlyContinue)) {
        $module = Join-Path $PSHOME 'Modules\Appx\Appx.psd1'
        if (-not (Test-Path -LiteralPath $module)) { return @() }
        Import-Module $module
    }
    foreach ($package in @(Get-AppxPackage -Name OpenAI.Codex -ErrorAction SilentlyContinue)) {
        if (-not $package.InstallLocation -or [string]$package.Status -ne 'Ok') { continue }
        $app = Join-Path $package.InstallLocation 'app'
        $desktop = Join-Path $app 'ChatGPT.exe'
        $native = Join-Path $app 'resources\codex.exe'
        if ((Test-Path -LiteralPath $desktop -PathType Leaf) -and (Test-Path -LiteralPath $native -PathType Leaf) -and
            (Get-Item -LiteralPath $desktop).Length -gt 0 -and (Get-Item -LiteralPath $native).Length -gt 0) {
            $packages += [pscustomobject]@{ desktopPath=$desktop; nativePath=$native; nodePath=(Join-Path $app 'resources\cua_node\bin\node.exe'); packageFamilyName=$package.PackageFamilyName }
        }
    }
    return $packages
}

function Test-GtamProfile([string]$Path) {
    return [bool]($Path -and (Test-Path -LiteralPath (Join-Path $Path 'Local State') -PathType Leaf))
}

function Get-GtamSha256([string]$File) {
    $sha = [Security.Cryptography.SHA256]::Create()
    try { return ([BitConverter]::ToString($sha.ComputeHash([IO.File]::ReadAllBytes($File)))).Replace('-', '').ToLowerInvariant() } finally { $sha.Dispose() }
}

function Get-GtamEntryDirectory {
    if ($env:GTAM_NATIVE_ENTRY_ROOT) { return [IO.Path]::GetFullPath($env:GTAM_NATIVE_ENTRY_ROOT) }
    return Join-Path $env:LOCALAPPDATA 'GTAM\control'
}

function Read-GtamInstallation([string]$EntryDirectory = (Get-GtamEntryDirectory)) {
    $file = Join-Path $EntryDirectory 'installation.json'
    if (Test-Path -LiteralPath $file -PathType Leaf) {
        $saved = Get-Content -LiteralPath $file -Raw -Encoding UTF8 | ConvertFrom-Json
        if ($saved.format -ne 1 -or $saved.pluginId -ne 'GTAM@gtam-local') { throw 'native_installation_invalid' }
        return $saved
    }
    return $null
}

function Write-GtamJson([string]$File, $Value) {
    $temporary = $File + '.' + [Guid]::NewGuid().ToString('N') + '.tmp'
    $backup = $File + '.' + [Guid]::NewGuid().ToString('N') + '.bak'
    try {
        $text = $Value | ConvertTo-Json -Depth 12
        if ([IO.File]::Exists($File) -and [IO.File]::ReadAllText($File) -ceq $text) { return }
        [IO.File]::WriteAllText($temporary, $text, (New-Object Text.UTF8Encoding($false)))
        if (Test-Path -LiteralPath $File) { [IO.File]::Replace($temporary, $File, $backup) }
        else { [IO.File]::Move($temporary, $File) }
    } finally {
        [IO.File]::Delete($temporary)
        [IO.File]::Delete($backup)
    }
}

function Test-GtamPackage([string]$PackageRoot, [string]$ExpectedManifestHash) {
    $root = [IO.Path]::GetFullPath($PackageRoot).TrimEnd('\') + '\'
    $hashFile = Join-Path $root 'SHA256SUMS.txt'
    if ($ExpectedManifestHash -and (Get-GtamSha256 $hashFile) -ine $ExpectedManifestHash) { throw 'native_package_manifest_changed' }
    foreach ($line in Get-Content -LiteralPath $hashFile -Encoding UTF8) {
        if ($line -notmatch '^([a-f0-9]{64})  (.+)$') { throw 'native_package_manifest_invalid' }
        $hash = $Matches[1]
        $file = [IO.Path]::GetFullPath((Join-Path $root $Matches[2]))
        if (-not $file.StartsWith($root, [StringComparison]::OrdinalIgnoreCase) -or (Get-GtamSha256 $file) -ine $hash) { throw 'native_package_integrity_failed' }
    }
}

function Invoke-GtamCodex([string]$NativePath, [string[]]$Arguments) {
    $result = & $NativePath @Arguments
    if ($LASTEXITCODE -ne 0) { throw ('native_cli_failed ' + ($Arguments -join ' ')) }
    return ($result -join [Environment]::NewLine | ConvertFrom-Json)
}

function Get-GtamShortcutSpec([string]$EntryDirectory) {
    $menu = if ($env:GTAM_NATIVE_SHORTCUT_ROOT) { $env:GTAM_NATIVE_SHORTCUT_ROOT } else { [Environment]::GetFolderPath('Programs') }
    return [pscustomobject]@{
        path = Join-Path $menu 'Codex（GTAM）.lnk'
        target = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
        arguments = '-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "' + (Join-Path $EntryDirectory 'Start-GTAM.ps1') + '" -EntryDirectory "' + $EntryDirectory + '"'
    }
}

function Test-GtamShortcut($Shortcut) {
    if (-not (Test-Path -LiteralPath $Shortcut.path -PathType Leaf)) { return $false }
    $shell = New-Object -ComObject WScript.Shell
    try {
        $link = $shell.CreateShortcut($Shortcut.path)
        return $link.TargetPath -ieq $Shortcut.target -and $link.Arguments -ceq $Shortcut.arguments
    } finally { [void][Runtime.InteropServices.Marshal]::FinalReleaseComObject($shell) }
}

function Get-GtamUserCli { return [Environment]::GetEnvironmentVariable('CODEX_CLI_PATH','User') }
function Set-GtamUserCli($Value) { [Environment]::SetEnvironmentVariable('CODEX_CLI_PATH',$Value,'User') }

function Set-GtamDefaultLauncher($Launcher, $Previous) {
    if ($env:GTAM_NATIVE_SHORTCUT_ROOT -or (Test-GtamPrivateEntry)) { return }
    $current = Get-GtamUserCli
    if ($current -ieq $Launcher) { return }
    if ($current -and $current -ine $Previous) { return }
    if (-not $current -and [Environment]::GetEnvironmentVariable('CODEX_CLI_PATH','Machine')) { return }
    Set-GtamUserCli $Launcher
}

function Test-GtamPrivateEntry {
    return $env:GTAM_SKIP_STANDALONE -eq '1' -or (Get-GtamEntryDirectory) -ine (Join-Path $env:LOCALAPPDATA 'GTAM\control')
}

function Get-GtamShortcutRoots {
    if ($env:GTAM_NATIVE_SHORTCUT_ROOT) { return [IO.Path]::GetFullPath($env:GTAM_NATIVE_SHORTCUT_ROOT) }
    if (Test-GtamPrivateEntry) { return }
    [Environment]::GetFolderPath('Programs')
    [Environment]::GetFolderPath('DesktopDirectory')
    $quick = Join-Path $env:APPDATA 'Microsoft\Internet Explorer\Quick Launch'
    $quick
    Join-Path $quick 'User Pinned\TaskBar'
    Join-Path $quick 'User Pinned\StartMenu'
}

function Test-GtamDesktopTarget($Target, $Environment) {
    if ($Target -ieq $Environment.desktopPath) { return $true }
    if (!$Target -or $Environment.packageFamilyName -notmatch '^OpenAI\.Codex_([a-z0-9]+)$') { return $false }
    # A previous version's directory may already be gone. Require the same Store
    # volume, package name, publisher, and executable, even for a renamed link.
    $publisher = $Matches[1]
    $app = Split-Path -Parent $Environment.desktopPath
    $store = Split-Path -Parent (Split-Path -Parent $app)
    $pattern = '^' + [Regex]::Escape($store) + '\\OpenAI\.Codex_\d+\.\d+\.\d+\.\d+_(x64|arm64|x86)__' + $publisher + '\\app\\ChatGPT\.exe$'
    return $Target -match $pattern
}

function Sync-GtamShortcuts([string]$EntryDirectory, $Environment, [switch]$Restore) {
    $spec = Get-GtamShortcutSpec $EntryDirectory
    $journal = Join-Path $EntryDirectory 'shortcuts.json'
    $records = @{}
    if (Test-Path -LiteralPath $journal) {
        $saved = Get-Content -LiteralPath $journal -Raw -Encoding UTF8 | ConvertFrom-Json
        foreach ($item in $saved.links) { $records[$item.path] = $item }
    }
    $explorer = Join-Path $env:SystemRoot 'explorer.exe'
    $appsFolder = 'shell:AppsFolder\' + $Environment.packageFamilyName + '!App'
    $shell = New-Object -ComObject WScript.Shell
    try {
        foreach ($root in @(Get-GtamShortcutRoots)) {
            if (!$root -or !(Test-Path -LiteralPath $root -PathType Container)) { continue }
            $recursive = $env:GTAM_NATIVE_SHORTCUT_ROOT -or $root -ieq [Environment]::GetFolderPath('Programs')
            $folders = New-Object 'Collections.Generic.Queue[string]'
            $folders.Enqueue($root)
            while ($folders.Count) {
                $folder = $folders.Dequeue()
                foreach ($file in Get-ChildItem -LiteralPath $folder -Force -ErrorAction SilentlyContinue) {
                    if ($file.Attributes -band [IO.FileAttributes]::ReparsePoint) { continue }
                    if ($file.PSIsContainer) {
                        if ($recursive) { $folders.Enqueue($file.FullName) }
                        continue
                    }
                    if ($file.Extension -ine '.lnk' -or $file.FullName -ieq $spec.path) { continue }
                    $path = $file.FullName
                    $record = $records[$path]
                    try { $link = $shell.CreateShortcut($path) } catch { continue }
                    $owned = $record -and $link.TargetPath -ieq $spec.target -and $link.Arguments -ceq $spec.arguments
                    if ($Restore) {
                        if (!$owned) { continue }
                        $packaged = $record.target -ieq $explorer -and $record.PSObject.Properties['arguments'] -and $record.arguments -in @($appsFolder, ('"' + $appsFolder + '"'))
                        $target = if ($packaged) { $explorer } else { $Environment.desktopPath }
                        $link.TargetPath = $target
                        $link.Arguments = if ($packaged) { $record.arguments } else { '' }
                        $link.WorkingDirectory = if ($record.workingDirectory -ieq (Split-Path -Parent $record.target)) { Split-Path -Parent $target } else { $record.workingDirectory }
                        $link.IconLocation = if ($record.icon -ieq ($record.target + ',0')) { $target + ',0' } else { $record.icon }
                    } else {
                        if ($owned -and $link.IconLocation -ieq ($Environment.desktopPath + ',0')) { continue }
                        if (!$owned) {
                            $packaged = $Environment.packageFamilyName -and $link.TargetPath -ieq $explorer -and $link.Arguments -in @($appsFolder, ('"' + $appsFolder + '"'))
                            if (!$packaged -and ($link.Arguments -or !(Test-GtamDesktopTarget $link.TargetPath $Environment))) { continue }
                            if ($file.Attributes -band [IO.FileAttributes]::ReadOnly) { continue }
                            $records[$path] = [pscustomobject]@{path=$path;target=$link.TargetPath;arguments=$link.Arguments;workingDirectory=$link.WorkingDirectory;icon=$link.IconLocation}
                            # Save restoration details before modifying the Shell link, including on reinstallation.
                            Write-GtamJson $journal @{links=@($records.Values)}
                        }
                        $link.TargetPath = $spec.target
                        $link.Arguments = $spec.arguments
                        $link.WorkingDirectory = $EntryDirectory
                        $link.IconLocation = $Environment.desktopPath + ',0'
                    }
                    $link.Save()
                }
            }
        }
        if ($Restore) { [IO.File]::Delete($journal) }
    } finally { [void][Runtime.InteropServices.Marshal]::FinalReleaseComObject($shell) }
}

function Invoke-GtamEntryLock([string]$EntryDirectory, [scriptblock]$Action) {
    $key = [IO.Path]::GetFullPath($EntryDirectory).TrimEnd('\').ToUpperInvariant()
    $sha = [Security.Cryptography.SHA256]::Create()
    try { $id = [BitConverter]::ToString($sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($key))) }
    finally { $sha.Dispose() }
    $mutex = New-Object Threading.Mutex($false, ('Local\GTAM-Entry-' + $id))
    $acquired = $false
    try {
        # Allow one normal startup probe for a concurrent entry update to finish.
        try { $acquired = $mutex.WaitOne(15000) } catch [Threading.AbandonedMutexException] { $acquired = $true }
        if (!$acquired) { throw 'native_entry_busy' }
        & $Action
    } finally {
        if ($acquired) { $mutex.ReleaseMutex() }
        $mutex.Dispose()
    }
}

function Install-GtamNativeEntry {
    param([string]$PackageRoot, [string]$InstalledRoot, $Environment, [string]$ConfigFile, [string]$DataRoot, [string]$CodexHome, [string]$EntryDirectory = (Get-GtamEntryDirectory))
    $EntryDirectory = [IO.Path]::GetFullPath($EntryDirectory)
    $previous = Read-GtamInstallation $EntryDirectory
    $shortcut = Get-GtamShortcutSpec $EntryDirectory
    if ((Test-Path -LiteralPath $shortcut.path) -and -not (Test-GtamShortcut $shortcut)) { throw 'native_shortcut_owned_by_other_application' }
    $manifestHash = (Get-GtamSha256 (Join-Path $PackageRoot 'SHA256SUMS.txt'))
    # Each frozen package has a launcher directory. An old running launcher can finish during upgrade.
    $runtime = Join-Path $EntryDirectory ('versions\' + $manifestHash.Substring(0,16))
    Sync-GtamEntryFiles $PackageRoot $EntryDirectory $runtime
    $saved = [pscustomobject]@{
        format=1; pluginId='GTAM@gtam-local'; packageRoot=[IO.Path]::GetFullPath($PackageRoot); manifestHash=$manifestHash
        installedRoot=[IO.Path]::GetFullPath($InstalledRoot); environment=$Environment
        codexHome=[IO.Path]::GetFullPath($CodexHome); configFile=[IO.Path]::GetFullPath($ConfigFile); dataRoot=[IO.Path]::GetFullPath($DataRoot)
        launcherDirectory=$runtime; shortcutPath=$shortcut.path; shortcut=$shortcut; state='ready_to_start'
    }
    if (@(Get-CimInstance Win32_Process -Filter "Name = 'ChatGPT.exe'" | Where-Object { $_.ExecutablePath -ieq $Environment.desktopPath }).Count -gt 0) { $saved.state = 'pending_restart' }
    Write-GtamLauncherConfiguration $saved
    Write-GtamJson (Join-Path $EntryDirectory 'installation.json') $saved
    $oldLauncher = if ($previous) { Join-Path $previous.launcherDirectory 'control-launcher.exe' }
    if ($Environment.packageFamilyName) {
        Set-GtamDefaultLauncher (Join-Path $runtime 'control-launcher.exe') $oldLauncher
    } elseif ($oldLauncher) { Set-GtamDefaultLauncher $null $oldLauncher }
    Update-GtamShortcuts $EntryDirectory $Environment
    return $saved
}

function Sync-GtamEntryFiles([string]$PackageRoot, [string]$EntryDirectory, [string]$runtime) {
    [void][IO.Directory]::CreateDirectory($runtime)
    foreach ($copy in @(
        @((Join-Path $PackageRoot 'control-launcher.exe'), (Join-Path $runtime 'control-launcher.exe')),
        @((Join-Path $PackageRoot 'plugin\scripts\verify-control-desktop.cjs'), (Join-Path $runtime 'verify-control-desktop.cjs')),
        @((Join-Path $PackageRoot 'plugin\scripts\native-control.ps1'), (Join-Path $EntryDirectory 'native-control.ps1')),
        @((Join-Path $PackageRoot 'Start-GTAM.ps1'), (Join-Path $EntryDirectory 'Start-GTAM.ps1'))
    )) {
        if (-not (Test-Path -LiteralPath $copy[1]) -or (Get-GtamSha256 $copy[0]) -ne (Get-GtamSha256 $copy[1])) { Copy-Item -LiteralPath $copy[0] -Destination $copy[1] -Force }
    }
}

function Update-GtamShortcuts([string]$EntryDirectory, $Environment) {
    $shortcut = Get-GtamShortcutSpec $EntryDirectory
    Sync-GtamShortcuts $EntryDirectory $Environment
    if ((Test-Path -LiteralPath $shortcut.path) -and -not (Test-GtamShortcut $shortcut)) { return }
    [void][IO.Directory]::CreateDirectory((Split-Path -Parent $shortcut.path))
    $shell = New-Object -ComObject WScript.Shell
    try {
        $link = $shell.CreateShortcut($shortcut.path)
        if ($link.TargetPath -ieq $shortcut.target -and $link.IconLocation -ieq ($Environment.desktopPath + ',0')) { return }
        $link.TargetPath = $shortcut.target
        $link.Arguments = $shortcut.arguments
        $link.WorkingDirectory = $EntryDirectory
        $link.Description = '启动 Codex 并验收 GTAM 原生控制通道'
        $link.IconLocation = $Environment.desktopPath + ',0'
        $link.Save()
    } finally { [void][Runtime.InteropServices.Marshal]::FinalReleaseComObject($shell) }
}

function Write-GtamLauncherConfiguration($Installation) {
    Write-GtamJson (Join-Path $Installation.launcherDirectory 'control-launcher.json') @{
        nodePath=$Installation.environment.nodePath; nativePath=$Installation.environment.nativePath
        packageFamilyName=$Installation.environment.packageFamilyName
        useStoreNode=($Installation.environment.nodePath -ieq (Join-Path (Split-Path -Parent $Installation.environment.desktopPath) 'resources\cua_node\bin\node.exe'))
        gatewayPath=(Join-Path $Installation.installedRoot 'bin\control-gateway.cjs')
        # Matches the launcher and existing Desktop verifier startup bound.
        startupTimeoutMs=15000; codexHome=$Installation.codexHome; configFile=$Installation.configFile; dataRoot=$Installation.dataRoot
    }
}

function Assert-GtamInstalledSource($Installation) {
    Test-GtamPackage $Installation.packageRoot $Installation.manifestHash
    $oldHome = $env:CODEX_HOME
    try {
        $env:CODEX_HOME = $Installation.codexHome
        $listed = Invoke-GtamCodex $Installation.environment.nativePath @('plugin','list','--json')
        $matches = @($listed.installed | Where-Object { $_.pluginId -eq $Installation.pluginId })
        $expected = [IO.Path]::GetFullPath((Join-Path $Installation.packageRoot 'plugin')).TrimEnd('\')
        if ($matches.Count -ne 1 -or -not $matches[0].enabled -or [IO.Path]::GetFullPath($matches[0].source.path).TrimEnd('\') -ine $expected) { throw 'native_plugin_source_mismatch' }
    } finally { $env:CODEX_HOME = $oldHome }
}

function Get-GtamConnectionStatus($Installation) {
    $request = @{
        entryDirectory=(Split-Path -Parent $Installation.launcherDirectory | Split-Path -Parent)
        dataRoot=$Installation.dataRoot; home=$Installation.codexHome; installedRoot=$Installation.installedRoot
        # Allow one launcher startup interval for a replacement app-server inside the 60 s status check.
        ownerWaitMs=15000
    }
    $info = New-Object Diagnostics.ProcessStartInfo
    $info.FileName = $Installation.environment.nodePath
    $info.Arguments = '"' + (Join-Path $Installation.installedRoot 'bin\control-status.cjs') + '"'
    $info.UseShellExecute=$false; $info.CreateNoWindow=$true; $info.RedirectStandardInput=$true; $info.RedirectStandardOutput=$true; $info.RedirectStandardError=$true
    $info.EnvironmentVariables['CODEX_HOME']=$Installation.codexHome
    $info.EnvironmentVariables['COMPACT_TRIGGER_CONFIG']=$Installation.configFile
    $info.EnvironmentVariables['COMPACT_TRIGGER_DATA']=$Installation.dataRoot
    $process = [Diagnostics.Process]::Start($info)
    $process.StandardInput.Write(($request | ConvertTo-Json -Compress)); $process.StandardInput.Close()
    $output=$process.StandardOutput.ReadToEndAsync(); $errors=$process.StandardError.ReadToEndAsync()
    # Read-only identity and RPC probes each use the existing 5-second allowance.
    if (-not $process.WaitForExit(60000)) { $process.Kill(); $process.WaitForExit(); throw 'native_status_timeout' }
    if ($process.ExitCode -ne 0) { throw ('native_status_failed ' + $errors.Result) }
    return ($output.Result | ConvertFrom-Json)
}

function Start-GtamEntry {
    param([string]$EntryDirectory = (Get-GtamEntryDirectory), [switch]$CheckOnly, [scriptblock]$BeforeLaunch)
    Invoke-GtamEntryLock $EntryDirectory { Invoke-GtamEntry $EntryDirectory -CheckOnly:$CheckOnly -BeforeLaunch $BeforeLaunch }
}

function Invoke-GtamEntry {
    param([string]$EntryDirectory, [switch]$CheckOnly, [switch]$RepairOnly, [scriptblock]$BeforeLaunch)
    $saved = Read-GtamInstallation $EntryDirectory
    if (-not $saved) { throw 'native_installation_missing (run Install.ps1)' }
    $previous = $saved.environment
    $environment = Resolve-GtamEnvironment -Previous $previous
    $saved.environment = $environment
    Assert-GtamInstalledSource $saved
    # The previous Desktop can still be running after the Store has switched the registered path.
    $running = @(Get-CimInstance Win32_Process -Filter "Name = 'ChatGPT.exe'" | Where-Object { $_.ExecutablePath -in @($previous.desktopPath, $environment.desktopPath) })
    if ($RepairOnly) {
        $expected = Join-Path $EntryDirectory ('versions\' + $saved.manifestHash.Substring(0,16))
        if ($saved.launcherDirectory -ine $expected) { throw 'native_launcher_directory_mismatch' }
        Sync-GtamEntryFiles $saved.packageRoot $EntryDirectory $expected
        Write-GtamLauncherConfiguration $saved
        if ($environment.packageFamilyName) { Set-GtamDefaultLauncher (Join-Path $expected 'control-launcher.exe') }
        Update-GtamShortcuts $EntryDirectory $environment
        if ($running.Count -and $previous.desktopPath -ine $environment.desktopPath) {
            # Retain the old identity until it exits so a click cannot start a second Desktop.
            $saved.environment = $previous
            $saved.state = 'pending_restart'
        } elseif ($saved.state -eq 'pending_restart' -and !$running.Count) { $saved.state = 'ready_to_start' }
        Write-GtamJson (Join-Path $EntryDirectory 'installation.json') $saved
        return @{desktop=$environment.desktopPath; roots=@(Get-GtamShortcutRoots); programs=(Split-Path -Parent (Get-GtamShortcutSpec $EntryDirectory).path); state=$saved.state}
    }
    if ($CheckOnly -or $running.Count -gt 0) {
        $status = Get-GtamConnectionStatus $saved
        # A slow WMI query gives no evidence that this Desktop needs a restart.
        $timedOut = $status.native.PSObject.Properties['reason'] -and $status.native.reason -eq 'desktop_process_timeout'
        if ($running.Count -gt 0 -and ($previous.desktopPath -ine $environment.desktopPath -or ($status.native.state -ne 'connected' -and !$timedOut))) {
            $status.native.state = 'pending_restart'
            if (-not $CheckOnly) {
                # Keep the old path until the launcher can switch with both versions closed.
                $saved.environment = $previous
                $saved.state = 'pending_restart'
                Write-GtamJson (Join-Path $EntryDirectory 'installation.json') $saved
            }
        }
        return $status
    }
    Update-GtamShortcuts $EntryDirectory $environment
    Write-GtamLauncherConfiguration $saved
    Write-GtamJson (Join-Path $EntryDirectory 'installation.json') $saved
    $parameters = @{ EntryDirectory=$saved.launcherDirectory; UserDataPath=$environment.userDataPath; DesktopPath=$environment.desktopPath; NativeEntryDirectory=$EntryDirectory }
    if ($environment.allowNewProfile) { $parameters.AllowNewProfile=$true }
    if ($BeforeLaunch) { & $BeforeLaunch }
    & (Join-Path $saved.installedRoot 'scripts\start-control-desktop.ps1') @parameters | Out-Null
    $saved.state='started'
    Write-GtamJson (Join-Path $EntryDirectory 'installation.json') $saved
    return Get-GtamConnectionStatus $saved
}

function Remove-GtamNativeEntry {
    param([string]$EntryDirectory = (Get-GtamEntryDirectory), [string]$PackageRoot, [string]$CodexHome)
    $saved = Read-GtamInstallation $EntryDirectory
    if (-not $saved) { return @{ removed=$false; reason='not_installed' } }
    if ($saved.packageRoot -ine [IO.Path]::GetFullPath($PackageRoot) -or $saved.codexHome -ine [IO.Path]::GetFullPath($CodexHome)) { return @{ removed=$false; reason='different_installation' } }
    $current = Resolve-GtamEnvironment -Previous $saved.environment
    Sync-GtamShortcuts $EntryDirectory $current -Restore
    Set-GtamDefaultLauncher $null (Join-Path $saved.launcherDirectory 'control-launcher.exe')
    if (Test-GtamShortcut $saved.shortcut) { Remove-Item -LiteralPath $saved.shortcut.path -Force }
    $root = [IO.Path]::GetFullPath($EntryDirectory).TrimEnd('\') + '\'
    foreach ($directory in @(Get-ChildItem -LiteralPath (Join-Path $EntryDirectory 'versions') -Directory)) {
        if ($directory.Name -notmatch '^[a-f0-9]{16}$' -or -not $directory.FullName.StartsWith($root,[StringComparison]::OrdinalIgnoreCase) -or ($directory.Attributes -band [IO.FileAttributes]::ReparsePoint)) { continue }
        foreach ($name in @('control-launcher.exe','control-launcher.json','verify-control-desktop.cjs','last-start.json')) {
            $file=Join-Path $directory.FullName $name
            if (Test-Path -LiteralPath $file -PathType Leaf) { Remove-Item -LiteralPath $file -Force }
        }
        if (@(Get-ChildItem -LiteralPath $directory.FullName -Force).Count -eq 0) { Remove-Item -LiteralPath $directory.FullName }
    }
    foreach ($name in @('Start-GTAM.ps1','native-control.ps1','installation.json')) {
        $file=Join-Path $EntryDirectory $name
        if (Test-Path -LiteralPath $file -PathType Leaf) { Remove-Item -LiteralPath $file -Force }
    }
    $versions = Join-Path $EntryDirectory 'versions'
    if ((Test-Path -LiteralPath $versions -PathType Container) -and @(Get-ChildItem -LiteralPath $versions -Force).Count -eq 0) { Remove-Item -LiteralPath $versions }
    if ((Test-Path -LiteralPath $EntryDirectory -PathType Container) -and @(Get-ChildItem -LiteralPath $EntryDirectory -Force).Count -eq 0) { Remove-Item -LiteralPath $EntryDirectory }
    return @{ removed=$true; userDataPreserved=$true }
}

function Resolve-GtamEnvironment {
    param([string]$DesktopPath, [string]$NodePath, [string]$UserDataPath, [pscustomobject]$Previous)
    $packages = @(Get-GtamDesktopPackages)
    $selected = $null
    if ($DesktopPath) {
        $selected = $packages | Where-Object { $_.desktopPath -ieq [IO.Path]::GetFullPath($DesktopPath) } | Select-Object -First 1
        if (-not $selected) {
            $selected = [pscustomobject]@{ desktopPath=[IO.Path]::GetFullPath($DesktopPath); nativePath=(Join-Path (Split-Path -Parent $DesktopPath) 'resources\codex.exe'); nodePath=''; packageFamilyName='' }
        }
    } elseif ($Previous -and $Previous.packageFamilyName) {
        $family = @($packages | Where-Object { $_.packageFamilyName -eq $Previous.packageFamilyName })
        if ($family.Count -gt 1) { throw 'native_desktop_ambiguous (use -DesktopPath)' }
        if ($family.Count -eq 0) { throw 'native_desktop_unavailable (waiting for registered package)' }
        $selected = $family[0]
    } elseif ($Previous -and (Test-Path -LiteralPath $Previous.desktopPath -PathType Leaf)) {
        $selected = $Previous
    }
    if (-not $selected) {
        if ($packages.Count -gt 1) { throw 'native_desktop_ambiguous (use -DesktopPath)' }
        if ($packages.Count -eq 0) { throw 'native_desktop_unavailable (use -DesktopPath)' }
        $selected = $packages[0]
    }
    foreach ($file in @($selected.desktopPath,$selected.nativePath)) { if (-not (Test-Path -LiteralPath $file -PathType Leaf)) { throw 'native_desktop_unavailable' } }
    if (-not $NodePath) {
        $command = Get-Command node.exe -ErrorAction SilentlyContinue
        $candidates = @($selected.nodePath,$env:CODEX_MCP_NODE_PATH,(Join-Path $env:USERPROFILE '.cache\codex-runtimes\codex-primary-runtime\dependencies\node\bin\node.exe'))
        # Preserve the installer's bundled runtime or an explicit selection. A Store-owned
        # runtime moves with Desktop and must be resolved from the current package instead.
        if ($Previous -and $Previous.PSObject.Properties['nodePath'] -and $Previous.nodePath) {
            $oldStoreNode = Join-Path (Split-Path -Parent $Previous.desktopPath) 'resources\cua_node\bin\node.exe'
            if ($Previous.nodePath -ine $oldStoreNode) { $candidates = @($Previous.nodePath) + $candidates }
        }
        if ($command) { $candidates += $command.Source }
        $NodePath = $candidates | Where-Object { $_ -and (Test-Path -LiteralPath $_ -PathType Leaf) } | Select-Object -First 1
    }
    if (-not $NodePath -or -not (Test-Path -LiteralPath $NodePath -PathType Leaf)) { throw 'native_node_unavailable' }
    $nodeVersion = & $NodePath --version
    if ($LASTEXITCODE -ne 0 -or $nodeVersion -notmatch '^v(\d+)\.' -or [int]$Matches[1] -lt 24) { throw 'native_node_requires_24' }
    $explicitProfile = [bool]$UserDataPath
    if (-not $UserDataPath -and $Previous) { $UserDataPath = $Previous.userDataPath }
    $allowNew = [bool](-not $explicitProfile -and $Previous -and $Previous.PSObject.Properties['allowNewProfile'] -and $Previous.allowNewProfile)
    if ($UserDataPath) {
        if (-not (Test-GtamProfile $UserDataPath) -and -not $allowNew) { throw 'native_profile_unverified' }
    } else {
        $running = @(Get-CimInstance Win32_Process -Filter "Name = 'ChatGPT.exe'" | Where-Object { $_.ExecutablePath -ieq $selected.desktopPath })
        $profiles = @($running | ForEach-Object { if ($_.CommandLine -match '--user-data-dir(?:=|\s+)(?:"([^"]+)"|([^\s"]+))') { if ($Matches[1]) { $Matches[1] } else { $Matches[2] } } } | Select-Object -Unique)
        if ($profiles.Count -eq 0) {
            $default = if ($selected.packageFamilyName) { Join-Path $env:LOCALAPPDATA ('Packages\'+$selected.packageFamilyName+'\LocalCache\Roaming\Codex\web\Codex') } else { Join-Path $env:APPDATA 'Codex' }
            $profiles = @($default, (Join-Path $env:APPDATA 'Codex')) | Where-Object { Test-GtamProfile $_ } | Select-Object -Unique
            $profiles = @($profiles)
            if ($profiles.Count -eq 0 -and $running.Count -eq 0) { $profiles = @($default); $allowNew = $true }
        }
        if ($profiles.Count -ne 1) { throw 'native_profile_ambiguous (use -UserDataPath)' }
        $UserDataPath = $profiles[0]
        if (-not $allowNew -and -not (Test-GtamProfile $UserDataPath)) { throw 'native_profile_unverified' }
    }
    [pscustomobject]@{ desktopPath=[IO.Path]::GetFullPath($selected.desktopPath); nativePath=[IO.Path]::GetFullPath($selected.nativePath); nodePath=[IO.Path]::GetFullPath($NodePath); userDataPath=[IO.Path]::GetFullPath($UserDataPath); packageFamilyName=$selected.packageFamilyName; allowNewProfile=$allowNew }
}
