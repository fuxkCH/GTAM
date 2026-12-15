param([string]$EntryDirectory, [switch]$CheckOnly)
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object Text.UTF8Encoding($false)
if (-not $EntryDirectory) {
    $EntryDirectory = if ($env:GTAM_NATIVE_ENTRY_ROOT) { $env:GTAM_NATIVE_ENTRY_ROOT } else { Join-Path $env:LOCALAPPDATA 'GTAM\control' }
}
try {
    . (Join-Path $EntryDirectory 'native-control.ps1')
    $status = Start-GtamEntry -EntryDirectory $EntryDirectory -CheckOnly:$CheckOnly
    $status | ConvertTo-Json -Depth 10
    if (-not $CheckOnly -and $status.native.state -eq 'pending_restart') {
        Add-Type -AssemblyName System.Windows.Forms
        [void][Windows.Forms.MessageBox]::Show('请从 Codex 应用菜单正常退出，再使用“Codex（GTAM）”入口启动。', 'GTAM 原生连接')
    }
} catch {
    if (-not $CheckOnly) {
        Add-Type -AssemblyName System.Windows.Forms
        [void][Windows.Forms.MessageBox]::Show($_.Exception.Message, 'GTAM 启动检查失败')
    }
    throw
}
