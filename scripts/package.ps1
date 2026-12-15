param([Parameter(Mandatory = $true)][string]$OutputDirectory)
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
Add-Type -AssemblyName System.IO.Compression, System.IO.Compression.FileSystem
$sourceRoot = Split-Path -Parent $PSScriptRoot
$manifest = Get-Content -LiteralPath (Join-Path $sourceRoot '.codex-plugin\plugin.json') -Raw -Encoding UTF8 | ConvertFrom-Json
$templateFile = Join-Path $sourceRoot 'config.defaults.json'
$configuration = Get-Content -LiteralPath $templateFile -Raw -Encoding UTF8 | ConvertFrom-Json
if (@($configuration.triggerPatterns | Where-Object { $_ -match 'ACCEPTANCE|TEST_COMPACT' }).Count -gt 0) { throw '请先移除临时验收触发标记，再生成安装包。' }
[void][System.IO.Directory]::CreateDirectory($OutputDirectory)
$target = Join-Path ([System.IO.Path]::GetFullPath($OutputDirectory)) ('GTAM-' + $manifest.version + '-windows.zip')
if (Test-Path -LiteralPath $target) { throw '目标安装包已存在；请显式选择另一个输出目录。' }
$files = @(& git -c core.quotePath=false -C $sourceRoot ls-files)
if ($LASTEXITCODE -ne 0) { throw '无法读取受版本控制的文件。' }
$entries = New-Object 'System.Collections.Generic.SortedDictionary[string,byte[]]' ([StringComparer]::Ordinal)
foreach ($relative in $files) {
    if ($relative -in @('scripts/build-installer.py', 'scripts/生成安装器.bat', 'tests/test-installer.py', 'tests/windows-installer.test.cjs')) { continue }
    if ($relative -match '^(packaging/|tests/evidence/|tests/research/|tests/test-package\.ps1$|tests/prototype-review\.test\.cjs$|tests/settings-package\.test\.cjs$|scripts/package\.ps1$|\.gitignore$|AGENTS\.md$|README\.md$|RoadMap\.md$|docs/)') { continue }
    $file = Join-Path $sourceRoot $relative
    if ($relative -eq 'config.json') { continue }
    if (Test-Path -LiteralPath $file -PathType Leaf) { $entries.Add(('plugin/' + $relative.Replace('\', '/')), [System.IO.File]::ReadAllBytes($file)) }
}
$entries.Add('plugin/config.json', [System.IO.File]::ReadAllBytes($templateFile))
foreach ($relative in @('Install.ps1', 'Uninstall.ps1', 'Start-GTAM.ps1', '启动Codex（GTAM）.cmd', '检查原生连接.cmd', '查看恢复状态.cmd', '插件参数设置.cmd')) { $entries.Add($relative, [System.IO.File]::ReadAllBytes((Join-Path $sourceRoot ('packaging/' + $relative)))) }
$entries.Add('安装说明.md', [System.IO.File]::ReadAllBytes((Join-Path $sourceRoot 'packaging\安装说明-分发版.md')))
$launcherBuild = Join-Path ([IO.Path]::GetFullPath($OutputDirectory)) ('.launcher-' + [Guid]::NewGuid().ToString('N'))
try {
    $built = & (Join-Path $PSScriptRoot 'build-control-launcher.ps1') -OutputDirectory $launcherBuild -BinaryOnly | ConvertFrom-Json
    $entries.Add('control-launcher.exe', [IO.File]::ReadAllBytes($built.executable))
    $agentHost = Join-Path $launcherBuild 'GTAM-Agent.exe'
    $compiler = Join-Path $env:SystemRoot 'Microsoft.NET/Framework64/v4.0.30319/csc.exe'
    $diagnostics = & $compiler /nologo /target:winexe /platform:x64 /optimize+ ('/out:' + $agentHost) (Join-Path $sourceRoot 'windows/agent-host.cs') 2>&1 | Out-String
    if ($LASTEXITCODE -ne 0) { throw ('Agent host compile failed: ' + $diagnostics) }
    $entries.Add('GTAM-Agent.exe', [IO.File]::ReadAllBytes($agentHost))
} finally {
    $allowedBuildRoot = [IO.Path]::GetFullPath($OutputDirectory).TrimEnd('\') + '\'
    if (-not [IO.Path]::GetFullPath($launcherBuild).StartsWith($allowedBuildRoot, [StringComparison]::OrdinalIgnoreCase)) { throw 'Launcher build cleanup escaped output directory' }
    if (Test-Path -LiteralPath $launcherBuild) { Remove-Item -LiteralPath $launcherBuild -Recurse -Force }
}
$entries.Add('.agents/plugins/marketplace.json', [System.IO.File]::ReadAllBytes((Join-Path $sourceRoot 'packaging/marketplace.json')))
$hashLines = New-Object 'System.Collections.Generic.List[string]'
$sha = [Security.Cryptography.SHA256]::Create()
try {
    foreach ($entry in $entries.GetEnumerator()) { $hashLines.Add(([BitConverter]::ToString($sha.ComputeHash($entry.Value))).Replace('-', '').ToLowerInvariant() + '  ' + $entry.Key) }
} finally { $sha.Dispose() }
$entries.Add('SHA256SUMS.txt', [Text.Encoding]::UTF8.GetBytes(($hashLines -join [char]10) + [char]10))
$archive = [System.IO.Compression.ZipFile]::Open($target, [System.IO.Compression.ZipArchiveMode]::Create)
try {
    foreach ($entry in $entries.GetEnumerator()) {
        $member = $archive.CreateEntry($entry.Key, [System.IO.Compression.CompressionLevel]::Optimal)
        $member.LastWriteTime = New-Object DateTimeOffset(2000, 1, 1, 0, 0, 0, [TimeSpan]::Zero)
        $stream = $member.Open()
        try { $stream.Write($entry.Value, 0, $entry.Value.Length) } finally { $stream.Dispose() }
    }
} finally { $archive.Dispose() }
$sha = [Security.Cryptography.SHA256]::Create()
try { $hash = ([BitConverter]::ToString($sha.ComputeHash([System.IO.File]::ReadAllBytes($target)))).Replace('-', '').ToLowerInvariant() } finally { $sha.Dispose() }
[System.IO.File]::WriteAllText(($target + '.sha256'), $hash + '  ' + [System.IO.Path]::GetFileName($target) + [char]10, (New-Object Text.UTF8Encoding($false)))
@{ package = $target; sha256 = $hash; members = $entries.Count } | ConvertTo-Json -Compress
