param([string]$AgentHost)
$ErrorActionPreference = 'Stop'
$sourceRoot = Split-Path -Parent $PSScriptRoot
$tempRoot = Join-Path $env:TEMP ('gtam-agent-lifecycle-' + [Guid]::NewGuid().ToString('N'))
$dataRoot = Join-Path $tempRoot 'data\'
$configFile = Join-Path $tempRoot 'config.json'
$isolatedHome = Join-Path $tempRoot 'codex-home'
$taskName = 'GTAM-Agent-Test-' + [Guid]::NewGuid().ToString('N')
$helper = Join-Path $sourceRoot 'scripts\standalone-agent.ps1'
$agent = Join-Path $sourceRoot 'bin\gtam-agent.cjs'
$node = if ($env:CODEX_MCP_NODE_PATH -and (Test-Path -LiteralPath $env:CODEX_MCP_NODE_PATH)) { $env:CODEX_MCP_NODE_PATH } else { (Get-Command node.exe -ErrorAction Stop).Source }
$oldData = $env:COMPACT_TRIGGER_DATA
$oldConfig = $env:COMPACT_TRIGGER_CONFIG
$oldHome = $env:CODEX_HOME
$agentPid = 0
$monitorPid = 0

function Invoke-AgentHelper([string]$Action) {
    & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $helper -Action $Action -AgentHost $agentHost -NodePath $node -AgentScript $agent -ConfigFile $configFile -DataRoot $dataRoot -TaskName $taskName
    if ($LASTEXITCODE -ne 0) { throw ('GTAM agent helper failed: ' + $Action) }
}

try {
    [void][IO.Directory]::CreateDirectory($tempRoot)
    [void][IO.Directory]::CreateDirectory($isolatedHome)
    if (-not $agentHost) {
        $agentHost = Join-Path $tempRoot 'GTAM-Agent.exe'
        $compiler = Join-Path $env:SystemRoot 'Microsoft.NET/Framework64/v4.0.30319/csc.exe'
        & $compiler /nologo /target:winexe /platform:x64 ('/out:' + $agentHost) (Join-Path $sourceRoot 'windows/agent-host.cs')
        if ($LASTEXITCODE -ne 0) { throw 'Agent host build failed.' }
    }
    [IO.File]::WriteAllText($configFile, '{"enabled":false,"scanEnabled":false,"scanIntervalSeconds":300}', (New-Object Text.UTF8Encoding($false)))
    $env:COMPACT_TRIGGER_DATA = $dataRoot
    $env:COMPACT_TRIGGER_CONFIG = $configFile
    $env:CODEX_HOME = $isolatedHome

    # Simulate a Codex update that removed the previous runtime without a clean shutdown.
    [void][IO.Directory]::CreateDirectory($dataRoot)
    $stateFile = Join-Path $dataRoot 'standalone.json'
    $stale = @{ running=$true; sourceRoot=$sourceRoot; agentPid=2147483647; agentOwner=@{createdAt='2000-01-01T00:00:00.0000000Z'} }
    [IO.File]::WriteAllText($stateFile, ($stale | ConvertTo-Json -Compress))
    $installed = Invoke-AgentHelper 'install'
    if ($installed -match 'PID=2147483647') { throw 'Agent installation accepted a stale owner.' }
    $task = Get-ScheduledTask -TaskName $taskName -ErrorAction Stop
    if ($task.Settings.RestartCount -ne 3) { throw 'Scheduled task restart policy was not applied.' }
    if ($task.Settings.DisallowStartIfOnBatteries) { throw 'The independent Agent cannot start on battery power.' }
    if ($task.Settings.StopIfGoingOnBatteries) { throw 'The independent Agent is stopped when power switches to battery.' }
    $deadline = [DateTime]::UtcNow.AddSeconds(15)
    do {
        Start-Sleep -Milliseconds 100
        if (Test-Path -LiteralPath $stateFile) { $state = Get-Content -LiteralPath $stateFile -Raw -Encoding UTF8 | ConvertFrom-Json }
    } while ((-not $state -or -not $state.running -or -not $state.agentOwner) -and [DateTime]::UtcNow -lt $deadline)
    if (-not $state -or -not $state.running -or -not $state.agentOwner) { throw 'Independent agent did not report a verified running identity.' }
    $agentPid = [int]$state.agentPid
    $monitorPid = [int]$state.monitorPid
    $agentProcess = Get-CimInstance Win32_Process -Filter ('ProcessId=' + $agentPid) -ErrorAction Stop
    $monitorProcess = Get-CimInstance Win32_Process -Filter ('ProcessId=' + $monitorPid) -ErrorAction Stop
    if (-not $agentProcess.CommandLine.Contains([IO.Path]::GetFullPath($agent))) { throw 'The scheduled task did not launch the GTAM agent entry point.' }
    if ([int]$monitorProcess.ParentProcessId -ne $agentPid -or -not $monitorProcess.CommandLine.Contains([IO.Path]::GetFullPath((Join-Path $sourceRoot 'bin\monitor.cjs')))) { throw 'The monitor is not an independent child of the GTAM agent.' }
    if ($agentProcess.CommandLine.Contains('ChatGPT.exe') -or $agentProcess.CommandLine.Contains('codex.exe')) { throw 'The agent was launched through a Codex executable.' }

    $hostProcess = Get-CimInstance Win32_Process -Filter ('ProcessId=' + $agentProcess.ParentProcessId)
    if ($task.Actions[0].Execute -ine $agentHost -or $hostProcess.ExecutablePath -ine $agentHost) { throw 'Expected the scheduled Agent host to supervise Node.' }
    # Probe only this test's processes, from a separate console-free process.
    $probe = Join-Path $tempRoot 'console-probe.exe'
    Add-Type -OutputAssembly $probe -OutputType WindowsApplication -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
class ConsoleProbe {
    [DllImport("kernel32.dll", SetLastError=true)] static extern bool AttachConsole(int pid);
    [DllImport("kernel32.dll")] static extern IntPtr GetConsoleWindow();
    static int Main(string[] args) {
        if (AttachConsole(Int32.Parse(args[0])))
            return GetConsoleWindow() == IntPtr.Zero ? 0 : 1;
        // ERROR_INVALID_HANDLE means the target has no console.
        return Marshal.GetLastWin32Error() == 6 ? 0 : 2;
    }
}
"@
    foreach ($processId in @($hostProcess.ProcessId, $agentPid, $monitorPid)) {
        $check = Start-Process -FilePath $probe -ArgumentList $processId -WindowStyle Hidden -Wait -PassThru
        if ($check.ExitCode -eq 1) { throw ('Unexpected console window for GTAM test process ' + $processId) }
        if ($check.ExitCode -ne 0) { throw ('Could not check console of GTAM test process ' + $processId) }
    }

    Invoke-AgentHelper 'uninstall'
    if (Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue) { throw 'The isolated scheduled task remained after uninstall.' }
    foreach ($processId in @($hostProcess.ProcessId, $agentPid, $monitorPid)) {
        if (Get-CimInstance Win32_Process -Filter ('ProcessId=' + $processId) -ErrorAction SilentlyContinue) { throw ('GTAM test process remains: ' + $processId) }
    }
    $state = Get-Content -LiteralPath $stateFile -Raw -Encoding UTF8 | ConvertFrom-Json
    if ($state.running) { throw 'The agent state did not confirm a clean stop.' }
    @{ result = 'passed'; noConsoleWindow = $true; hostPid = $hostProcess.ProcessId; agentPid = $agentPid; monitorPid = $monitorPid; taskRestartCount = $task.Settings.RestartCount; disallowStartIfOnBatteries = $task.Settings.DisallowStartIfOnBatteries; stopIfGoingOnBatteries = $task.Settings.StopIfGoingOnBatteries; isolatedHome = $true; isolatedConfig = $true; cleanUninstall = $true } | ConvertTo-Json -Compress
}
finally {
    $env:COMPACT_TRIGGER_DATA = $oldData
    $env:COMPACT_TRIGGER_CONFIG = $oldConfig
    $env:CODEX_HOME = $oldHome
    if (Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue) {
        try { Invoke-AgentHelper 'uninstall' } catch { Unregister-ScheduledTask -TaskName $taskName -Confirm:$false -ErrorAction SilentlyContinue }
    }
    if (Test-Path -LiteralPath $tempRoot) {
        $resolved = (Get-Item -LiteralPath $tempRoot).FullName
        $parent = [IO.Path]::GetFullPath($env:TEMP).TrimEnd([char]92)
        if ([IO.Path]::GetDirectoryName($resolved) -ne $parent -or ((Get-Item -LiteralPath $resolved).Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw 'Unsafe Agent test cleanup target.' }
    }
    Remove-Item -LiteralPath $tempRoot -Recurse -Force -ErrorAction SilentlyContinue
}
