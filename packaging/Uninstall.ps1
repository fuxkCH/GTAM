Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'plugin\scripts\native-control.ps1')
$entry = Read-GtamInstallation
if (-not $entry) { throw '未找到本安装包的本机安装记录。请先运行 Install.ps1 修复入口。' }
if ($entry.packageRoot -ine [IO.Path]::GetFullPath($PSScriptRoot)) { throw '请使用当前已安装版本目录中的 Uninstall.ps1。' }
$environment = Resolve-GtamEnvironment -Previous $entry.environment
$codex = $environment.nativePath
$env:CODEX_HOME=$entry.codexHome
$env:COMPACT_TRIGGER_DATA=$entry.dataRoot
$env:COMPACT_TRIGGER_CONFIG=$entry.configFile
$running = @(Get-CimInstance Win32_Process -Filter "Name = 'ChatGPT.exe'" | Where-Object { $_.ExecutablePath -in @($entry.environment.desktopPath, $environment.desktopPath) })
if ($running.Count -gt 0) { throw '请先从 Codex 应用菜单正常退出，再卸载插件。' }
$agentScript = Join-Path (Join-Path (Join-Path $PSScriptRoot 'plugin') 'scripts') 'standalone-agent.ps1'
if ($env:GTAM_SKIP_STANDALONE -ne '1' -and (Test-Path -LiteralPath $agentScript -PathType Leaf)) {
    $agentData = if ($env:COMPACT_TRIGGER_DATA) { $env:COMPACT_TRIGGER_DATA } else { Join-Path (Join-Path (Join-Path $env:LOCALAPPDATA 'Codex') 'plugins') 'compact-on-trigger' }
    & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $agentScript -Action uninstall -DataRoot $agentData
    if ($LASTEXITCODE -ne 0) { throw 'GTAM 独立后台进程停止失败；未继续卸载插件。' }
}
& $codex plugin remove 'GTAM@gtam-local' --json
if ($LASTEXITCODE -ne 0) { throw '插件卸载失败；配置和恢复证据保持原样。' }
& $codex plugin marketplace remove 'gtam-local' --json
if ($LASTEXITCODE -ne 0) { throw '插件已卸载，但本地 Marketplace 移除失败。' }
Invoke-GtamEntryLock (Get-GtamEntryDirectory) {
    [void](Remove-GtamNativeEntry -PackageRoot $PSScriptRoot -CodexHome $entry.codexHome)
}
Write-Output '卸载完成。用户配置与恢复记录已保留，解压目录可自行移除。'
