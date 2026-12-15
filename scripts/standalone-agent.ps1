param(
    [Parameter(Mandatory = $true)][ValidateSet('install', 'stop', 'uninstall')][string]$Action,
    [string]$NodePath,
    [string]$AgentScript,
    [string]$EntryDirectory,
    [string]$ConfigFile,
    [Parameter(Mandatory = $true)][string]$DataRoot,
    [string]$TaskName = 'GTAM-Agent',
    [string]$AgentHost
)
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

function Read-AgentState([string]$Root = $DataRoot) {
    $file = Join-Path $Root 'standalone.json'
    if (-not (Test-Path -LiteralPath $file -PathType Leaf)) { return $null }
    try { return (Get-Content -LiteralPath $file -Raw -Encoding UTF8 | ConvertFrom-Json) } catch { return $null }
}

function Get-OwnedProcess([int]$ProcessId, [string]$EntryPoint, [string]$CreatedAt = '') {
    if ($ProcessId -le 0 -or -not $EntryPoint) { return $null }
    try {
        $process = Get-CimInstance Win32_Process -Filter ('ProcessId=' + $ProcessId) -ErrorAction Stop
        if (-not $process -or -not $process.ExecutablePath -or [IO.Path]::GetFileName([string]$process.ExecutablePath) -notin @('node.exe', 'node')) { return $null }
        $separator = [string][char]92
        $commandLine = ([string]$process.CommandLine).Replace('/', $separator)
        $expected = [IO.Path]::GetFullPath($EntryPoint).Replace('/', $separator)
        if ($commandLine.IndexOf($expected, [StringComparison]::OrdinalIgnoreCase) -lt 0) { return $null }
        if ($CreatedAt -and $process.CreationDate.ToUniversalTime().ToString('o') -ne $CreatedAt) { return $null }
        return $process
    } catch { return $null }
}

function Remove-LogonTask {
    if (Get-Command Unregister-ScheduledTask -ErrorAction SilentlyContinue) {
        Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue | Unregister-ScheduledTask -Confirm:$false -ErrorAction SilentlyContinue
    } else {
        & schtasks.exe /Delete /TN $TaskName /F 2>$null | Out-Null
    }
}

function Stop-Agent([switch]$RemoveTask) {
    $task = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue | Select-Object -First 1
    $agentDataRoot = $DataRoot
    if ($task -and $task.Actions.Count -gt 0 -and $task.Actions[0].Arguments -match '--data-root\s+"([^"]+)"') { $agentDataRoot = [string]$Matches[1] }
    if ($RemoveTask) { Remove-LogonTask }
    $state = Read-AgentState $agentDataRoot
    if (-not $state) { return }
    $sourceRoot = [string]$state.sourceRoot
    if (-not $sourceRoot -or -not [IO.Path]::IsPathRooted($sourceRoot)) { return }
    $binRoot = Join-Path $sourceRoot 'bin'
    $agentPid = [int]$state.agentPid
    $savedAgentOwner = if ($state.PSObject.Properties['agentOwner']) { $state.agentOwner } else { $null }
    $agentCreatedAt = if ($savedAgentOwner -and $savedAgentOwner.createdAt) { [string]$savedAgentOwner.createdAt } else { '' }
    $ownedAgent = Get-OwnedProcess $agentPid (Join-Path $binRoot 'gtam-agent.cjs') $agentCreatedAt
    if ($ownedAgent) {
        $request = Join-Path $agentDataRoot 'standalone.stop'
        [IO.File]::WriteAllText($request, (@{ agentPid = [int]$state.agentPid } | ConvertTo-Json -Compress), (New-Object Text.UTF8Encoding($false)))
        $deadline = [DateTime]::UtcNow.AddSeconds(10)
        do {
            Start-Sleep -Milliseconds 100
            $state = Read-AgentState $agentDataRoot
            if (-not $state) { $ownedAgent = $null; break }
            $ownedAgent = Get-OwnedProcess $agentPid (Join-Path $binRoot 'gtam-agent.cjs') $agentCreatedAt
        } while ($ownedAgent -and [DateTime]::UtcNow -lt $deadline)
    }
    if ($ownedAgent) {
        $savedMonitorOwner = if ($state.PSObject.Properties['monitorOwner']) { $state.monitorOwner } else { $null }
        $monitorCreatedAt = if ($savedMonitorOwner -and $savedMonitorOwner.createdAt) { [string]$savedMonitorOwner.createdAt } else { '' }
        $ownedMonitor = Get-OwnedProcess ([int]$state.monitorPid) (Join-Path $binRoot 'monitor.cjs') $monitorCreatedAt
        if ($state.monitorPid -and (-not $ownedMonitor -or [int]$ownedMonitor.ParentProcessId -ne $agentPid)) { throw 'GTAM 监视进程身份无法确认；未强制结束进程。' }
        if ($ownedMonitor) { Stop-Process -Id ([int]$ownedMonitor.ProcessId) -Force -ErrorAction SilentlyContinue }
        Stop-Process -Id ([int]$ownedAgent.ProcessId) -Force -ErrorAction SilentlyContinue
    }
}

if ($Action -eq 'stop') { Stop-Agent; Write-Output 'GTAM 独立后台进程已停止。'; exit 0 }
if ($Action -eq 'uninstall') { Stop-Agent -RemoveTask; Write-Output 'GTAM 独立后台进程已停止，登录启动任务已移除。'; exit 0 }
if (-not $NodePath -or -not (Test-Path -LiteralPath $NodePath -PathType Leaf)) { throw '缺少可用的 Node.js 运行时。' }
if (-not $AgentScript -or -not (Test-Path -LiteralPath $AgentScript -PathType Leaf)) { throw '缺少 GTAM 独立进程入口。' }
if (-not $AgentHost) { $AgentHost = Join-Path $PSScriptRoot '..\..\GTAM-Agent.exe' }
if (-not (Test-Path -LiteralPath $AgentHost -PathType Leaf)) { throw '缺少 GTAM 后台启动程序。' }
$AgentHost = [IO.Path]::GetFullPath($AgentHost)
if (-not $ConfigFile) { $ConfigFile = Join-Path (Join-Path $env:USERPROFILE 'plugins') (Join-Path 'compact-on-trigger' 'config.json') }
[void][IO.Directory]::CreateDirectory($DataRoot)
Stop-Agent -RemoveTask
# Escape trailing backslashes before the closing quotes in the task command line.
$agentData = [IO.Path]::GetFullPath($DataRoot) -replace '\\$', '\\'
$agentArgs = '"{0}" --data-root "{1}" --config-file "{2}"' -f [IO.Path]::GetFullPath($AgentScript), $agentData, [IO.Path]::GetFullPath($ConfigFile)
if ($EntryDirectory) {
    $entryPath = [IO.Path]::GetFullPath($EntryDirectory) -replace '\\$', '\\'
    $agentArgs += ' --entry-directory "{0}"' -f $entryPath
}
$hostArgs = '"{0}" {1}' -f [IO.Path]::GetFullPath($NodePath), $agentArgs
$actionObject = New-ScheduledTaskAction -Execute $AgentHost -Argument $hostArgs
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
$principal = New-ScheduledTaskPrincipal -UserId ([string]::Concat($env:USERDOMAIN, [char]92, $env:USERNAME)) -LogonType Interactive -RunLevel Limited
$taskSettings = New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1) -ExecutionTimeLimit ([TimeSpan]::Zero) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
Register-ScheduledTask -TaskName $TaskName -Action $actionObject -Trigger $trigger -Principal $principal -Settings $taskSettings -Force | Out-Null
Start-ScheduledTask -TaskName $TaskName
$deadline = [DateTime]::UtcNow.AddSeconds(10)
$verified = $false
do {
    Start-Sleep -Milliseconds 100
    $state = Read-AgentState
    if (-not $state -or -not $state.running -or -not $state.agentOwner -or -not $state.PSObject.Properties['monitorOwner'] -or -not $state.monitorOwner) { continue }
    $agent = Get-OwnedProcess $state.agentPid $AgentScript $state.agentOwner.createdAt
    if (-not $agent -or $agent.ExecutablePath -ine $NodePath) { continue }
    $monitor = Get-OwnedProcess $state.monitorPid (Join-Path (Split-Path -Parent $AgentScript) 'monitor.cjs') $state.monitorOwner.createdAt
    $verified = $monitor -and $monitor.ParentProcessId -eq $agent.ProcessId
} while (-not $verified -and [DateTime]::UtcNow -lt $deadline)
if (-not $verified) { Stop-Agent; throw 'GTAM 独立后台进程启动未确认。' }
Write-Output ('GTAM 独立后台进程已启动，PID=' + $state.agentPid + '；登录后会自动启动。')
