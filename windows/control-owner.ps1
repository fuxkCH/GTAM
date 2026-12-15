$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = New-Object Text.UTF8Encoding($false)
[Console]::OutputEncoding = New-Object Text.UTF8Encoding($false)
. (Join-Path $PSScriptRoot 'control-process.ps1')
try {
    $request = [Console]::In.ReadToEnd() | ConvertFrom-Json
    $next = [int]$request.pid
    if ($next -le 0) { throw 'control_owner_invalid_pid' }
    $processes = @{}
    foreach ($entry in Get-CimInstance Win32_Process) { $processes[[int]$entry.ProcessId] = $entry }
    $chain = @()
    $seen = @{}
    $childCreated = [DateTime]::MaxValue
    # A finite ancestry guard rejects cycles or corrupt process metadata.
    while ($next -gt 0 -and !$seen.ContainsKey($next) -and $chain.Count -lt 64) {
        $seen[$next] = $true
        $current = $processes[$next]
        if (!$current -or $current.CreationDate -gt $childCreated) { break }
        $chain += @{ pid = [int]$current.ProcessId; parentPid = [int]$current.ParentProcessId; executable = Get-ControlProcessExecutable $current; createdAt = $current.CreationDate.ToUniversalTime().ToString('o') }
        $childCreated = $current.CreationDate
        $next = [int]$current.ParentProcessId
    }
    if ($chain.Count -ge 64) { throw 'control_owner_ancestry_too_deep' }
    $private = $null
    if ($request.directory) {
        $directory = [IO.Path]::GetFullPath([string]$request.directory)
        $item = Get-Item -LiteralPath $directory -Force
        if (!$item.PSIsContainer -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw 'control_owner_directory_changed' }
        $user = [Security.Principal.WindowsIdentity]::GetCurrent().User
        $acl = [IO.Directory]::GetAccessControl($directory)
        $rules = @($acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]))
        $inheritance = [Security.AccessControl.InheritanceFlags]'ContainerInherit,ObjectInherit'
        $private = $acl.AreAccessRulesProtected -and $acl.GetOwner([Security.Principal.SecurityIdentifier]).Value -eq $user.Value -and $rules.Count -eq 1
        if ($private) {
            $rule = $rules[0]
            $private = $rule.AccessControlType -eq 'Allow' -and $rule.IdentityReference.Value -eq $user.Value -and $rule.FileSystemRights -eq 'FullControl' -and $rule.InheritanceFlags -eq $inheritance -and $rule.PropagationFlags -eq 'None'
        }
    }
    [Console]::WriteLine((@{ok = $true; chain = $chain; directoryPrivate = $private} | ConvertTo-Json -Depth 5 -Compress))
} catch {
    [Console]::WriteLine((@{ok = $false; reason = $_.Exception.Message} | ConvertTo-Json -Compress))
    exit 1
}
