param(
    [Parameter(Mandatory = $true)][string]$DataRoot,
    [Parameter(Mandatory = $true)][string]$ConfigFile,
    [Parameter(Mandatory = $true)][ValidatePattern('^(none|\d+\.\d+\.\d+)$')][string]$SourceVersion,
    [Parameter(Mandatory = $true)][ValidatePattern('^\d+\.\d+\.\d+$')][string]$TargetVersion,
    [string[]]$PreviousPluginRoot = @(),
    [switch]$CreateSnapshot,
    [switch]$CheckOnly
)
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
Add-Type -AssemblyName System.IO.Compression, System.IO.Compression.FileSystem

function Get-ProcessIndex {
    try {
        $items = @(Get-CimInstance -ClassName Win32_Process -ErrorAction Stop)
    } catch {
        throw 'upgrade_drain_process_list_unknown'
    }
    $index = @{}
    foreach ($item in $items) { $index[[int]$item.ProcessId] = $item }
    return $index
}

function Assert-NoPluginEntrypoints($Processes, $PluginRoots) {
    $roots = @($PluginRoots | Where-Object { $_ } | ForEach-Object { [IO.Path]::GetFullPath($_).TrimEnd('\').ToLowerInvariant() })
    if (-not $roots.Count) { return }
    foreach ($item in $Processes.Values) {
        if ([int]$item.ProcessId -eq $PID) { continue }
        $commandLine = ([string]$item.CommandLine).Replace('/', '\').ToLowerInvariant().Replace('\\?\', '')
        foreach ($root in $roots) { if ($commandLine -match ([regex]::Escape($root) + '(?=[\\\s"'']|$)')) { throw 'upgrade_drain_hook_or_monitor_active' } }
    }
}

function Test-SameLeaseOwner($Owner, $Process) {
    if (!$Process) { return $false }
    if (!$Process.CreationDate -or !$Process.ParentProcessId -or !$Process.ExecutablePath) { throw 'upgrade_drain_lease_unknown' }
    $created = if ($Process.CreationDate -is [DateTime]) { $Process.CreationDate } else { [Management.ManagementDateTimeConverter]::ToDateTime([string]$Process.CreationDate) }
    $createdAt = $created.ToUniversalTime().ToString('o')
    return ([int]$Process.ProcessId -eq [int]$Owner.pid) -and ([int]$Process.ParentProcessId -eq [int]$Owner.parentPid) -and
        ([string]::Equals($createdAt, [string]$Owner.createdAt, [StringComparison]::Ordinal)) -and
        ([string]::Equals([IO.Path]::GetFullPath([string]$Process.ExecutablePath), [IO.Path]::GetFullPath([string]$Owner.executable), [StringComparison]::OrdinalIgnoreCase))
}

function Assert-UpgradeDrained($Root, $Processes, $PluginRoots) {
    Assert-NoPluginEntrypoints $Processes $PluginRoots
    foreach ($lockFile in @((Join-Path $Root 'monitor.lock'), (Join-Path $Root 'desktop.lock'), ($ConfigFile + '.settings.lock'))) {
        if (-not (Test-Path -LiteralPath $lockFile)) { continue }
        try { $lock = Get-Content -LiteralPath $lockFile -Raw -Encoding UTF8 | ConvertFrom-Json }
        catch { throw 'upgrade_drain_lock_unknown' }
        if (-not $lock -or -not $lock.PSObject.Properties['pid']) { throw 'upgrade_drain_lock_unknown' }
        if ($lock.pid -isnot [int] -and $lock.pid -isnot [long] -or $lock.pid -le 0) { throw 'upgrade_drain_lock_unknown' }
        if ($Processes.ContainsKey([int]$lock.pid)) { throw 'upgrade_drain_active_lock' }
    }
    $monitorFile = Join-Path $Root 'monitor.json'
    if (Test-Path -LiteralPath $monitorFile) {
        try { $monitor = Get-Content -LiteralPath $monitorFile -Raw -Encoding UTF8 | ConvertFrom-Json }
        catch { throw 'upgrade_drain_monitor_unknown' }
        if ($monitor.running -eq $true) {
            if ($monitor.pid -isnot [int] -and $monitor.pid -isnot [long]) { throw 'upgrade_drain_monitor_unknown' }
            if ($Processes.ContainsKey([int]$monitor.pid)) {
                throw 'upgrade_drain_monitor_active'
            }
        }
    }
    foreach ($directoryName in @('leases', 'writers')) {
    $leaseDirectory = Join-Path $Root $directoryName
    if (-not (Test-Path -LiteralPath $leaseDirectory)) { continue }
    $directory = Get-Item -LiteralPath $leaseDirectory -Force
    if (($directory.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) { throw 'upgrade_drain_lease_unknown' }
    foreach ($file in Get-ChildItem -LiteralPath $leaseDirectory -File -Filter '*.json' -Force -ErrorAction Stop) {
        if (($file.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) { throw 'upgrade_drain_lease_unknown' }
        try { $lease = Get-Content -LiteralPath $file.FullName -Raw -Encoding UTF8 | ConvertFrom-Json }
        catch { throw 'upgrade_drain_lease_unknown' }
        if (!$lease -or !$lease.PSObject.Properties['owner'] -or !$lease.PSObject.Properties['nonce']) { throw 'upgrade_drain_lease_unknown' }
        $owner = $lease.owner
        foreach ($field in @('pid', 'createdAt', 'parentPid', 'executable')) { if (!$owner -or !$owner.PSObject.Properties[$field]) { throw 'upgrade_drain_lease_unknown' } }
        if ($owner.pid -isnot [int] -and $owner.pid -isnot [long] -or $owner.pid -le 0 -or !$owner.createdAt -or $owner.parentPid -isnot [int] -and $owner.parentPid -isnot [long] -or !$owner.executable -or !$lease.nonce) { throw 'upgrade_drain_lease_unknown' }
        if ($Processes.ContainsKey([int]$owner.pid) -and (Test-SameLeaseOwner $owner $Processes[[int]$owner.pid])) { throw 'upgrade_drain_active_lease' }
    }
    }
}

function Get-Sha256([string]$File) {
    $sha = [Security.Cryptography.SHA256]::Create()
    $stream = [IO.File]::OpenRead($File)
    try { return ([BitConverter]::ToString($sha.ComputeHash($stream))).Replace('-', '').ToLowerInvariant() }
    finally { $stream.Dispose(); $sha.Dispose() }
}

function Get-DowngradeTasks($Root) {
    $directory = Join-Path $Root 'tasks'
    if (-not (Test-Path -LiteralPath $directory)) { return @() }
    $result = New-Object 'System.Collections.Generic.List[object]'
    foreach ($file in Get-ChildItem -LiteralPath $directory -File -Filter '*.json' -Force -ErrorAction Stop) {
        try {
            $task = Get-Content -LiteralPath $file.FullName -Raw -Encoding UTF8 | ConvertFrom-Json
            foreach ($field in @('stateSchemaVersion', 'jobKind', 'jobKey', 'sourceThreadId', 'interruptionId', 'phase', 'attemptIndex', 'roundIndex', 'commandReceipt', 'pauseReceipt')) {
                if (-not $task.PSObject.Properties[$field]) { throw 'upgrade_drain_downgrade_task_unknown' }
            }
        } catch { throw 'upgrade_drain_downgrade_task_unknown' }
        if ($task.stateSchemaVersion -ne 1) { throw 'upgrade_drain_downgrade_task_unknown' }
        if ($task.phase -in @('resolved', 'superseded')) { continue }
        if ($task.jobKind -ne 'exception_recovery' -or $task.phase -notin @('queued', 'waiting_retry') -or
            $task.attemptIndex -ne 0 -or $task.roundIndex -ne 0 -or $task.commandReceipt -or $task.pauseReceipt -or
            -not $task.sourceThreadId -or -not $task.interruptionId) { throw 'upgrade_drain_downgrade_task_not_convertible' }
        if ($task.jobKey -ne ([string]$task.sourceThreadId + [char]10 + [string]$task.interruptionId)) { throw 'upgrade_drain_downgrade_task_unknown' }
        $stateSha = [Security.Cryptography.SHA256]::Create()
        try { $stateKey = ([BitConverter]::ToString($stateSha.ComputeHash([Text.Encoding]::UTF8.GetBytes([string]$task.jobKey)))).Replace('-', '').ToLowerInvariant() }
        finally { $stateSha.Dispose() }
        if (Test-Path -LiteralPath (Join-Path $Root ('state\' + $stateKey + '.json'))) { throw 'upgrade_drain_downgrade_task_not_convertible' }
        $sha = [Security.Cryptography.SHA256]::Create()
        try { $key = ([BitConverter]::ToString($sha.ComputeHash([Text.Encoding]::UTF8.GetBytes([string]$task.sourceThreadId)))).Replace('-', '').ToLowerInvariant() }
        finally { $sha.Dispose() }
        $pendingFile = Join-Path $Root ('pending\' + $key + '.json')
        if (Test-Path -LiteralPath $pendingFile) {
            try { $existing = Get-Content -LiteralPath $pendingFile -Raw -Encoding UTF8 | ConvertFrom-Json }
            catch { throw 'upgrade_drain_downgrade_task_unknown' }
            if ($existing.id -ne $task.sourceThreadId -or $existing.turnId -ne $task.interruptionId) { throw 'upgrade_drain_downgrade_pending_conflict' }
            continue
        }
        if (@($result | Where-Object { $_.file -eq $pendingFile }).Count) { throw 'upgrade_drain_downgrade_pending_conflict' }
        $result.Add(@{ file = $pendingFile; value = @{ id = [string]$task.sourceThreadId; stop = $true; turnId = [string]$task.interruptionId } })
    }
    return $result.ToArray()
}

function Write-LegacyPending($Records) {
    foreach ($record in $Records) {
        $directory = Split-Path -Parent ([string]$record.file)
        [void][IO.Directory]::CreateDirectory($directory)
        $temporary = [string]$record.file + '.' + [Guid]::NewGuid().ToString('N') + '.tmp'
        try {
            $stream = New-Object IO.FileStream($temporary, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::None)
            try { $bytes = [Text.Encoding]::UTF8.GetBytes(($record.value | ConvertTo-Json -Compress)); $stream.Write($bytes, 0, $bytes.Length); $stream.Flush($true) }
            finally { $stream.Dispose() }
            [IO.File]::Move($temporary, [string]$record.file)
        } finally { if (Test-Path -LiteralPath $temporary) { Remove-Item -LiteralPath $temporary -Force } }
    }
}

function Get-SnapshotFiles($Root, $Config) {
    $files = New-Object 'System.Collections.Generic.List[object]'
    if (Test-Path -LiteralPath $Config) {
        $item = Get-Item -LiteralPath $Config -Force
        if (!$item.PSIsContainer -and ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -eq 0) { $files.Add(@{ source = $item.FullName; entry = 'config/config.json' }) }
        else { throw 'upgrade_drain_config_unknown' }
    }
    foreach ($name in @('monitor.json', 'writer.json', 'writers', 'state', 'pending', 'tasks', 'leases', 'model-tests.jsonl', '临时模型测试记录.md')) {
        $path = Join-Path $Root $name
        if (-not (Test-Path -LiteralPath $path)) { continue }
        $item = Get-Item -LiteralPath $path -Force
        if (($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) { throw 'upgrade_drain_state_unknown' }
        if (!$item.PSIsContainer) { $files.Add(@{ source = $item.FullName; entry = 'data/' + $name }); continue }
        $directories = New-Object 'System.Collections.Generic.Queue[string]'
        $directories.Enqueue($path)
        while ($directories.Count) {
            foreach ($child in Get-ChildItem -LiteralPath $directories.Dequeue() -Force -ErrorAction Stop) {
                if (($child.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) { throw 'upgrade_drain_state_unknown' }
                if ($child.PSIsContainer) { $directories.Enqueue($child.FullName); continue }
                $relative = $child.FullName.Substring($Root.TrimEnd('\').Length).TrimStart('\').Replace('\', '/')
                $files.Add(@{ source = $child.FullName; entry = 'data/' + $relative })
            }
        }
    }
    return @($files | Sort-Object -Property entry)
}

function New-UpgradeSnapshot($Root, $Config, $FromVersion, $ToVersion) {
    $snapshotDirectory = Join-Path $Root 'upgrade-snapshots'
    if (Test-Path -LiteralPath $snapshotDirectory) {
        $existing = Get-Item -LiteralPath $snapshotDirectory -Force
        if (($existing.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) { throw 'upgrade_drain_snapshot_unknown' }
    } else { [void][IO.Directory]::CreateDirectory($snapshotDirectory) }
    $stamp = [DateTime]::UtcNow.ToString('yyyyMMddTHHmmssfffZ')
    $name = 'gtam-upgrade-' + $FromVersion + '-to-' + $ToVersion + '-' + $stamp + '-' + [Guid]::NewGuid().ToString('N') + '.zip'
    $target = Join-Path $snapshotDirectory $name
    $temporary = $target + '.tmp'
    try {
    $files = Get-SnapshotFiles $Root $Config
    $metadata = New-Object 'System.Collections.Generic.List[object]'
    $archive = [IO.Compression.ZipFile]::Open($temporary, [IO.Compression.ZipArchiveMode]::Create)
    try {
        foreach ($file in $files) {
            $entry = $archive.CreateEntry([string]$file.entry, [IO.Compression.CompressionLevel]::Optimal)
            $input = [IO.File]::OpenRead([string]$file.source); $output = $entry.Open()
            try { $input.CopyTo($output) } finally { $output.Dispose(); $input.Dispose() }
            $metadata.Add(@{ path = [string]$file.entry; sha256 = Get-Sha256 ([string]$file.source) })
        }
        $manifest = @{ schemaVersion = 1; sourceVersion = $FromVersion; targetVersion = $ToVersion; createdAt = [DateTime]::UtcNow.ToString('o'); entries = $metadata.ToArray() } | ConvertTo-Json -Depth 5 -Compress
        $manifestEntry = $archive.CreateEntry('snapshot.json', [IO.Compression.CompressionLevel]::Optimal)
        $stream = $manifestEntry.Open(); $writer = New-Object IO.StreamWriter($stream, (New-Object Text.UTF8Encoding($false)))
        try { $writer.Write($manifest) } finally { $writer.Dispose() }
    } finally { $archive.Dispose() }
    $durable = [IO.File]::Open($temporary, [IO.FileMode]::Open, [IO.FileAccess]::ReadWrite, [IO.FileShare]::None)
    try { $durable.Flush($true) } finally { $durable.Dispose() }
    $check = [IO.Compression.ZipFile]::OpenRead($temporary)
    try {
        foreach ($item in $metadata) {
            $entry = $check.GetEntry([string]$item.path)
            if (!$entry) { throw 'upgrade_drain_snapshot_verify_failed' }
            $stream = $entry.Open(); $sha = [Security.Cryptography.SHA256]::Create()
            try { $actual = ([BitConverter]::ToString($sha.ComputeHash($stream))).Replace('-', '').ToLowerInvariant() }
            finally { $stream.Dispose(); $sha.Dispose() }
            if ($actual -ne $item.sha256) { throw 'upgrade_drain_snapshot_verify_failed' }
        }
    } finally { $check.Dispose() }
    [IO.File]::Move($temporary, $target)
    return @{ path = $target; entries = @($metadata | ForEach-Object { $_.path }) }
    } finally { if (Test-Path -LiteralPath $temporary) { Remove-Item -LiteralPath $temporary -Force } }
}

$root = [IO.Path]::GetFullPath($DataRoot)
if (Test-Path -LiteralPath $root) {
    $rootItem = Get-Item -LiteralPath $root -Force
    if (!$rootItem.PSIsContainer -or ($rootItem.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) { throw 'upgrade_drain_data_root_unknown' }
}
$processes = Get-ProcessIndex
Assert-UpgradeDrained $root $processes $PreviousPluginRoot
$downgradeTasks = @()
if ($SourceVersion -ne 'none') {
    try { $from = [Version]::Parse($SourceVersion); $to = [Version]::Parse($TargetVersion) }
    catch { throw 'upgrade_drain_version_unknown' }
    if ($to -lt $from) { $downgradeTasks = @(Get-DowngradeTasks $root) }
}
if ($CheckOnly -or -not $CreateSnapshot) { @{ ready = $true; sourceVersion = $SourceVersion; targetVersion = $TargetVersion; snapshot = $null; entries = @() } | ConvertTo-Json -Compress; return }
if (-not (Test-Path -LiteralPath $root)) { [void][IO.Directory]::CreateDirectory($root) }
$snapshot = New-UpgradeSnapshot $root ([IO.Path]::GetFullPath($ConfigFile)) $SourceVersion $TargetVersion
Assert-UpgradeDrained $root (Get-ProcessIndex) $PreviousPluginRoot
Write-LegacyPending $downgradeTasks
@{ ready = $true; sourceVersion = $SourceVersion; targetVersion = $TargetVersion; snapshot = $snapshot.path; entries = $snapshot.entries; downgradeConvertedCount = $downgradeTasks.Count } | ConvertTo-Json -Depth 5 -Compress
