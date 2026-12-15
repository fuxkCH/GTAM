param([switch]$ValidateOnly, [ValidateSet('auto','zh-CN','zh-TW','en-US')][string]$Language='auto', [string]$DesktopPath, [string]$NodePath, [string]$UserDataPath, [switch]$NoLaunch)
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
function Get-Sha256([string]$File) {
    $sha = [Security.Cryptography.SHA256]::Create()
    try { return ([BitConverter]::ToString($sha.ComputeHash([System.IO.File]::ReadAllBytes($File)))).Replace('-', '').ToLowerInvariant() } finally { $sha.Dispose() }
}
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
$packageRoot = [System.IO.Path]::GetFullPath($PSScriptRoot).TrimEnd('\') + '\'
$manifestPath = Join-Path $PSScriptRoot 'plugin\.codex-plugin\plugin.json'
$manifest = Get-Content -LiteralPath $manifestPath -Raw -Encoding UTF8 | ConvertFrom-Json
if ($manifest.name -ne 'GTAM') { throw '安装包的插件名称不正确。' }
foreach ($line in Get-Content -LiteralPath (Join-Path $PSScriptRoot 'SHA256SUMS.txt') -Encoding UTF8) {
    if ($line -notmatch '^([a-f0-9]{64})  (.+)$') { throw '安装包校验表格式不正确。' }
    $expectedHash = $Matches[1]
    $relativePath = $Matches[2]
    $file = [System.IO.Path]::GetFullPath((Join-Path $PSScriptRoot $relativePath))
    if (-not $file.StartsWith($packageRoot, [StringComparison]::OrdinalIgnoreCase)) { throw '安装包路径超出包目录。' }
    if ((Get-Sha256 $file) -ne $expectedHash) { throw ('文件校验失败：' + $relativePath) }
}
if ($ValidateOnly) { @{ valid = $true; version = $manifest.version; pluginId = 'GTAM@gtam-local' } | ConvertTo-Json -Compress; exit 0 }
. (Join-Path $PSScriptRoot 'plugin\scripts\native-control.ps1')
$savedEntry = Read-GtamInstallation
$discovery = @{ DesktopPath=$DesktopPath; NodePath=$NodePath; UserDataPath=$UserDataPath }
if ($savedEntry) { $discovery.Previous=$savedEntry.environment }
$nativeEnvironment = Resolve-GtamEnvironment @discovery
$codex = $nativeEnvironment.nativePath
$node = $nativeEnvironment.nodePath
$codexHome = if ($env:CODEX_HOME) { [IO.Path]::GetFullPath($env:CODEX_HOME) } elseif ($savedEntry) { $savedEntry.codexHome } else { Join-Path $env:USERPROFILE '.codex' }
$env:CODEX_HOME = $codexHome
if ($savedEntry) {
    if (-not $env:COMPACT_TRIGGER_CONFIG) { $env:COMPACT_TRIGGER_CONFIG=$savedEntry.configFile }
    if (-not $env:COMPACT_TRIGGER_DATA) { $env:COMPACT_TRIGGER_DATA=$savedEntry.dataRoot }
}
function Invoke-Codex([string[]]$Arguments) {
    if (Get-Command rtk -ErrorAction SilentlyContinue) { $result = & rtk proxy $codex @Arguments }
    else { $result = & $codex @Arguments }
    if ($LASTEXITCODE -ne 0) { throw ('Codex 命令失败：' + ($Arguments -join ' ')) }
    return ($result -join [Environment]::NewLine | ConvertFrom-Json)
}
$current = Invoke-Codex -Arguments @('plugin', 'list', '--json')
$previous = @($current.installed | Where-Object { $_.name -in @('compact-on-trigger','GTAM') })
$marketplaces = Invoke-Codex -Arguments @('plugin', 'marketplace', 'list', '--json')
$registered = @($marketplaces.marketplaces | Where-Object { $_.name -in @('compact-on-trigger-local','gtam-local') })
$targetMarketplace = @($registered | Where-Object { $_.name -eq 'gtam-local' -and $_.root -and [System.IO.Path]::GetFullPath($_.root).TrimEnd('\') -eq $packageRoot.TrimEnd('\') })
$previousPluginRoots = New-Object 'System.Collections.Generic.List[string]'
foreach ($plugin in $previous) {
    if ($plugin.PSObject.Properties['source'] -and $plugin.source.path) { $previousPluginRoots.Add([string]$plugin.source.path) }
    $hooks = if ($plugin.PSObject.Properties['hooks']) { @($plugin.hooks) } else { @() }
    foreach ($hook in $hooks) {
        if ($hook.sourcePath -and [string]$hook.sourcePath -match '[\\/]hooks[\\/]hooks\.json$') { $previousPluginRoots.Add((Split-Path -Parent (Split-Path -Parent ([string]$hook.sourcePath))) ) }
    }
}
foreach ($marketplace in $registered) { if ($marketplace.root) { $previousPluginRoots.Add([string]$marketplace.root) } }
$previousPluginRoots = @($previousPluginRoots | Where-Object { $_ } | Select-Object -Unique)
if ($previous.Count -gt 0 -and $previousPluginRoots.Count -eq 0) { throw '升级排空无法核验旧插件入口路径；未更改安装或运行数据。' }
if ($previous.Count -gt 0 -and -not $previous[0].version) { throw '升级排空无法识别旧插件版本；未更改安装或运行数据。' }
$settingsFile = if ($env:COMPACT_TRIGGER_CONFIG) { [System.IO.Path]::GetFullPath($env:COMPACT_TRIGGER_CONFIG) } else { Join-Path $env:USERPROFILE 'plugins\compact-on-trigger\config.json' }
$settingsRoot = Split-Path -Parent $settingsFile
$dataRoot = if ($env:COMPACT_TRIGGER_DATA) { [System.IO.Path]::GetFullPath($env:COMPACT_TRIGGER_DATA) } else { Join-Path $env:LOCALAPPDATA 'Codex\plugins\compact-on-trigger' }
$drainScript = Join-Path $PSScriptRoot 'plugin\scripts\upgrade-drain.ps1'
if (-not (Test-Path -LiteralPath $drainScript -PathType Leaf)) { throw '安装包缺少升级排空工具；未更改安装或运行数据。' }
$sourceVersion = if ($previous.Count -gt 0) { [string]$previous[0].version } else { 'none' }
$writerFile = Join-Path $dataRoot 'writer.json'
if (Test-Path -LiteralPath $writerFile) {
    $writerState = Get-Content -LiteralPath $writerFile -Raw -Encoding UTF8 | ConvertFrom-Json
    if ($sourceVersion -eq 'none' -or $writerState.phase -eq 'draining') { $sourceVersion = [string]$writerState.writerVersion }
    if ($writerState.PSObject.Properties['sourceRoots']) { $previousPluginRoots = @(@($previousPluginRoots) + @($writerState.sourceRoots) | Where-Object { $_ } | Select-Object -Unique) }
}
$writerCommand = Join-Path $PSScriptRoot 'plugin\bin\writer.cjs'
function Invoke-WriterTransition([string]$Action, [string]$Token, [string]$Snapshot) {
    $request = @{ action = $Action; dataRoot = $dataRoot; ownerPid = $PID; sourceVersion = $sourceVersion; targetVersion = [string]$manifest.version; sourceRoots = @($previousPluginRoots); token = $Token; snapshot = $Snapshot }
    $info = New-Object Diagnostics.ProcessStartInfo
    $info.FileName = $node
    $info.Arguments = '"' + $writerCommand + '"'
    $info.UseShellExecute = $false
    $info.CreateNoWindow = $true
    $info.RedirectStandardInput = $true
    $info.RedirectStandardOutput = $true
    $info.RedirectStandardError = $true
    $process = [Diagnostics.Process]::Start($info)
    $process.StandardInput.Write(($request | ConvertTo-Json -Compress))
    $process.StandardInput.Close()
    $output = $process.StandardOutput.ReadToEndAsync()
    $errors = $process.StandardError.ReadToEndAsync()
    $process.WaitForExit()
    if ($process.ExitCode -ne 0) { throw ('插件写入版本交接失败：' + $errors.Result) }
    $result = $output.Result | ConvertFrom-Json
    if ($result.ok -ne $true) { throw '插件写入版本交接未确认。' }
    return $result
}
$agentScript = Join-Path (Join-Path $PSScriptRoot 'plugin') 'scripts'
$agentScript = Join-Path $agentScript 'standalone-agent.ps1'
if ($env:GTAM_SKIP_STANDALONE -ne '1') {
    if (-not (Test-Path -LiteralPath $agentScript -PathType Leaf)) { throw '安装包缺少 GTAM 独立进程生命周期工具；未更改安装或运行数据。' }
    & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $agentScript -Action stop -DataRoot $dataRoot
    if ($LASTEXITCODE -ne 0) { throw '旧 GTAM 独立后台进程停止失败；未继续升级。' }
}
$transition = Invoke-WriterTransition 'begin' '' ''
$drainParameters = @{ DataRoot = $dataRoot; ConfigFile = $settingsFile; SourceVersion = $sourceVersion; TargetVersion = [string]$manifest.version }
if ($previousPluginRoots.Count -gt 0) { $drainParameters.PreviousPluginRoot = $previousPluginRoots }
if ($sourceVersion -ne 'none') { $drainParameters.CreateSnapshot = $true } else { $drainParameters.CheckOnly = $true }
try {
    $drainResult = (& $drainScript @drainParameters | ConvertFrom-Json)
    if ($drainResult.ready -ne $true) { throw '升级排空未确认；未更改安装或运行数据。' }
} catch { [void](Invoke-WriterTransition 'cancel' $transition.token ''); throw }
if ($drainResult.snapshot) { Write-Output ('升级前配置与状态快照已保存：' + $drainResult.snapshot) }
foreach ($plugin in $previous) { [void](Invoke-Codex -Arguments @('plugin', 'remove', $plugin.pluginId, '--json')) }
foreach ($marketplace in $registered) { if ($marketplace.root -and [System.IO.Path]::GetFullPath($marketplace.root).TrimEnd('\') -ne $packageRoot.TrimEnd('\')) { [void](Invoke-Codex -Arguments @('plugin', 'marketplace', 'remove', $marketplace.name, '--json')) } }
[void][System.IO.Directory]::CreateDirectory($settingsRoot)
if (-not (Test-Path -LiteralPath $settingsFile)) {
    $template = Join-Path $PSScriptRoot 'plugin\config.json'
    if ($Language -eq 'auto') { Copy-Item -LiteralPath $template -Destination $settingsFile }
    else {
        $initial = Get-Content -LiteralPath $template -Raw -Encoding UTF8 | ConvertFrom-Json
        $initial.settingsUi.language = $Language
        $temporary = $settingsFile + '.' + [Guid]::NewGuid().ToString('N') + '.tmp'
        try {
            [IO.File]::WriteAllText($temporary, ($initial | ConvertTo-Json -Depth 20), (New-Object Text.UTF8Encoding($false)))
            [IO.File]::Move($temporary, $settingsFile)
        } finally { [IO.File]::Delete($temporary) }
    }
}
if ($targetMarketplace.Count -eq 0) { [void](Invoke-Codex -Arguments @('plugin', 'marketplace', 'add', $PSScriptRoot, '--json')) }
$installed = Invoke-Codex -Arguments @('plugin', 'add', 'GTAM@gtam-local', '--json')
[void](Invoke-WriterTransition 'finish' $transition.token ([string]$drainResult.snapshot))
$entry = Invoke-GtamEntryLock (Get-GtamEntryDirectory) {
    Install-GtamNativeEntry -PackageRoot $PSScriptRoot -InstalledRoot ([IO.Path]::GetFullPath([string]$installed.installedPath)) -Environment $nativeEnvironment -ConfigFile $settingsFile -DataRoot $dataRoot -CodexHome $codexHome
}
if ($env:GTAM_SKIP_STANDALONE -ne '1') {
    $installedRoot = [System.IO.Path]::GetFullPath([string]$installed.installedPath)
    $agentScript = Join-Path $installedRoot 'scripts\standalone-agent.ps1'
    if (-not (Test-Path -LiteralPath $agentScript -PathType Leaf)) { throw '已安装缓存缺少 GTAM 独立进程安装工具。' }
    # Agent and MCP must use the same installed root for the verified runtime handoff.
    & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $agentScript -Action install -AgentHost (Join-Path $PSScriptRoot 'GTAM-Agent.exe') -NodePath $node -AgentScript (Join-Path $installedRoot 'bin\gtam-agent.cjs') -ConfigFile $settingsFile -DataRoot $dataRoot -EntryDirectory (Get-GtamEntryDirectory)
    if ($LASTEXITCODE -ne 0) { throw 'GTAM 独立后台进程启动失败；插件已注册，但恢复扫描未启动。' }
}
if (-not $NoLaunch -and $entry.state -eq 'ready_to_start') {
    Start-GtamEntry | ConvertTo-Json -Depth 10
} else {
    @{ installation=$entry.state; shortcut=$entry.shortcutPath; nativeVerified=$false; nextAction='从 Codex 应用菜单正常退出后，使用 Codex（GTAM）入口启动，并运行检查原生连接。' } | ConvertTo-Json -Depth 6
}
$installed | ConvertTo-Json -Depth 6
Write-Output '插件和原生启动入口已安装。请保留此解压目录。在 Codex 设置的 Hooks 中审阅并信任 GTAM，再在聊天中调用 compact_trigger_status 核验 Agent 交接。'
