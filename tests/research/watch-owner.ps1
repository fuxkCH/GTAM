$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot '../../windows/control-process.ps1')
try {
    $expected = [Console]::In.ReadToEnd() | ConvertFrom-Json
    $held = [Diagnostics.Process]::GetProcessById([int]$expected.pid)
    $null = $held.Handle
    $actual = Get-CimInstance Win32_Process -Filter "ProcessId=$([int]$expected.pid)"
    if (!$actual -or $held.HasExited -or $actual.CreationDate.ToUniversalTime().ToString('o') -cne $expected.createdAt -or [int]$actual.ParentProcessId -ne [int]$expected.parentPid -or (Get-ControlProcessExecutable $actual) -ine $expected.executable) { throw 'owner_changed' }
    [Console]::WriteLine('{"ready":true}')
    $held.WaitForExit()
} catch {
    [Console]::WriteLine('{"ready":false}')
    exit 1
} finally {
    if ($held) { $held.Dispose() }
}
