$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = New-Object Text.UTF8Encoding($false)
[Console]::OutputEncoding = New-Object Text.UTF8Encoding($false)
$created = $false
try {
    $request = [Console]::In.ReadToEnd() | ConvertFrom-Json
    $directory = [IO.Path]::GetFullPath([string]$request.path)
    $existing = Test-Path -LiteralPath $directory
    if ($existing -and $request.verifyExisting -ne $true) { throw 'private_directory_already_exists' }
    $user = [Security.Principal.WindowsIdentity]::GetCurrent().User
    # Native Windows socket validation requires exactly one owner-only ACE.
    $security = New-Object Security.AccessControl.DirectorySecurity
    $security.SetAccessRuleProtection($true, $false)
    $security.SetOwner($user)
    $inheritance = [Security.AccessControl.InheritanceFlags]'ContainerInherit,ObjectInherit'
    $rule = New-Object Security.AccessControl.FileSystemAccessRule($user, [Security.AccessControl.FileSystemRights]::FullControl, $inheritance, [Security.AccessControl.PropagationFlags]::None, [Security.AccessControl.AccessControlType]::Allow)
    [void]$security.AddAccessRule($rule)
    if (!$existing) {
        [void][IO.Directory]::CreateDirectory($directory, $security)
        $created = $true
    }
    $item = Get-Item -LiteralPath $directory -Force
    if (!$item.PSIsContainer -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw 'private_directory_changed' }
    $actual = [IO.Directory]::GetAccessControl($directory)
    $rules = @($actual.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]))
    $owner = $actual.GetOwner([Security.Principal.SecurityIdentifier]).Value
    if (!$actual.AreAccessRulesProtected -or $owner -ne $user.Value -or $rules.Count -ne 1) { throw 'private_directory_acl_invalid' }
    $rule = $rules[0]
    if ($rule.AccessControlType -ne 'Allow' -or $rule.IdentityReference.Value -ne $user.Value -or $rule.FileSystemRights -ne 'FullControl' -or $rule.InheritanceFlags -ne $inheritance -or $rule.PropagationFlags -ne 'None') { throw 'private_directory_acl_invalid' }
    [Console]::WriteLine((@{ok = $true; path = $directory; ownerSid = $owner; protected = $actual.AreAccessRulesProtected; allowedSids = @($rules | ForEach-Object { $_.IdentityReference.Value } | Sort-Object -Unique)} | ConvertTo-Json -Compress))
} catch {
    [Console]::WriteLine((@{ok = $false; created = $created; reason = $_.Exception.Message} | ConvertTo-Json -Compress))
    exit 1
}
