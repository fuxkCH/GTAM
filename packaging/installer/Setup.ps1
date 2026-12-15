param(
    [ValidateSet('Install', 'Check', 'Launch', 'Uninstall')][string]$Action = 'Install',
    [Parameter(Mandatory = $true)][string]$InstallRoot,
    [Parameter(Mandatory = $true)][string]$PackageRoot,
    [string]$Version,
    [string]$PayloadHash,
    [string]$DesktopPath,
    [string]$UserDataPath,
    [ValidateSet('auto','zh-CN','zh-TW','en-US')][string]$Language = 'auto',
    [int]$SetupPid,
    [switch]$NoLaunch
)
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object Text.UTF8Encoding($false)
$InstallRoot = [IO.Path]::GetFullPath($InstallRoot).TrimEnd('\')
$PackageRoot = [IO.Path]::GetFullPath($PackageRoot).TrimEnd('\')
$packagesRoot = Join-Path $InstallRoot 'packages'
if (-not $PackageRoot.StartsWith(($packagesRoot + '\'), [StringComparison]::OrdinalIgnoreCase)) { throw 'setup_package_outside_installation' }
foreach ($directory in @($InstallRoot, $packagesRoot, $PackageRoot)) {
    if ((Get-Item -LiteralPath $directory -ErrorAction Stop).Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'setup_directory_is_reparse_point' }
}
$receiptFile = Join-Path $InstallRoot 'setup-installation.json'
$resultFile = Join-Path $InstallRoot 'setup-result.json'
$registryName = 'Software\Microsoft\Windows\CurrentVersion\Uninstall\GTAM'
if ($env:GTAM_SETUP_REGISTRY_KEY) {
    if ($env:GTAM_SETUP_REGISTRY_KEY -notmatch '^HKCU:\\Software\\GTAM\\InstallerTests\\[A-Za-z0-9-]+$') { throw 'setup_registry_test_scope_invalid' }
    $registryName = $env:GTAM_SETUP_REGISTRY_KEY.Substring(6)
}
$registryKey = 'HKCU:\' + $registryName
. (Join-Path $PackageRoot 'plugin\scripts\native-control.ps1')
function Write-SetupJson([string]$File, $Value) {
    $temporary = $File + '.tmp'
    $backup = $File + '.bak'
    [IO.File]::WriteAllText($temporary, ($Value | ConvertTo-Json -Depth 12), (New-Object Text.UTF8Encoding($false)))
    try {
        if (Test-Path -LiteralPath $File) { [IO.File]::Replace($temporary, $File, $backup) }
        else { [IO.File]::Move($temporary, $File) }
    } finally { [IO.File]::Delete($temporary); [IO.File]::Delete($backup) }
}
if ($Action -eq 'Uninstall') {
    $saved = Get-Content -LiteralPath $receiptFile -Raw -Encoding UTF8 | ConvertFrom-Json
    if ($saved.installRoot -ine $InstallRoot -or $saved.packageRoot -ine $PackageRoot -or $saved.registryKey -ine $registryKey) { throw 'setup_uninstall_receipt_mismatch' }
    if ($SetupPid) {
        $setup = Get-Process -Id $SetupPid -ErrorAction Stop
        $executable = Join-Path $InstallRoot 'GTAM-Setup.exe'
        if ($setup.Path -ine $executable -and (Get-GtamSha256 $setup.Path) -ne (Get-GtamSha256 $executable)) { throw 'setup_uninstall_owner_mismatch' }
    }
    & (Join-Path $PackageRoot 'Uninstall.ps1')
    $registration = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey($registryName)
    $owned = $false
    if ($registration) {
        try { $owned = $registration.GetValue('InstallLocation') -ieq $InstallRoot } finally { $registration.Dispose() }
    }
    if ($owned) { [Microsoft.Win32.Registry]::CurrentUser.DeleteSubKey($registryName, $false) }
    Write-SetupJson $resultFile @{ installed=$false; uninstalled=$true; packageRoot=$PackageRoot }
    [IO.File]::Delete($receiptFile)
    if ($SetupPid) {
        $marker = Join-Path $InstallRoot 'setup-uninstalling'
        $log = Join-Path $InstallRoot 'setup.log'
        [IO.File]::WriteAllText($marker, [string]$SetupPid)
        [Console]::WriteLine('setup.cleanup')
        [Console]::Out.Flush()
        try {
            $setup.WaitForExit()
            [IO.File]::Delete($executable)
            [IO.File]::Delete($log)
        } catch {
            [IO.File]::WriteAllText(($log + '.cleanup'), $_.Exception.Message)
        } finally {
            [IO.File]::Delete($marker)
        }
        if (-not [IO.Directory]::EnumerateFileSystemEntries($InstallRoot).GetEnumerator().MoveNext()) {
            [IO.Directory]::Delete($InstallRoot)
        }
    }
    return
}
if ($Action -eq 'Install') {
    $parameters = @{ NodePath=(Join-Path $PackageRoot 'runtime\node.exe'); NoLaunch=$true }
    if ($DesktopPath) { $parameters.DesktopPath=$DesktopPath }
    if ($UserDataPath) { $parameters.UserDataPath=$UserDataPath }
    $parameters.Language=$Language
    Write-Output 'setup.detect'
    & (Join-Path $PackageRoot 'Install.ps1') @parameters | Out-Host
    $nativeEntry = Read-GtamInstallation
    if (-not $nativeEntry -or $nativeEntry.packageRoot -ine $PackageRoot) { throw 'setup_native_entry_not_confirmed' }
    $previous = if (Test-Path -LiteralPath $receiptFile) { Get-Content -LiteralPath $receiptFile -Raw -Encoding UTF8 | ConvertFrom-Json } else { $null }
    $managed = @($PackageRoot)
    if ($previous -and $previous.PSObject.Properties['packages']) { $managed += @($previous.packages) }
    $executable = Join-Path $InstallRoot 'GTAM-Setup.exe'
    $receipt = @{ format=1; installRoot=$InstallRoot; packageRoot=$PackageRoot; version=$Version; payloadHash=$PayloadHash; registryKey=$registryKey; packages=@($managed | Select-Object -Unique) }
    $properties = @{
        DisplayName='GTAM'; DisplayVersion=$Version; Publisher='GTAM'; InstallLocation=$InstallRoot
        DisplayIcon=$executable; UninstallString=('"'+$executable+'" --uninstall --install-root "'+$InstallRoot+'"')
        QuietUninstallString=('"'+$executable+'" --uninstall --silent --install-root "'+$InstallRoot+'"')
    }
    $registration = [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey($registryName)
    try {
        foreach ($name in $properties.Keys) { $registration.SetValue($name, $properties[$name], [Microsoft.Win32.RegistryValueKind]::String) }
        foreach ($name in @('NoModify', 'NoRepair')) { $registration.SetValue($name, 1, [Microsoft.Win32.RegistryValueKind]::DWord) }
    } finally { $registration.Dispose() }
    Write-SetupJson $receiptFile $receipt
}
Write-Output 'setup.checking'
$launchError = $null
$entryOptions = @{ CheckOnly=($NoLaunch -or $Action -eq 'Check') }
if ($Action -eq 'Install' -and -not $NoLaunch) {
    $entryOptions.BeforeLaunch = {
        # Keep progress outside the connection object and flush it before Desktop starts.
        [Console]::WriteLine('setup.autoLaunch')
        [Console]::Out.Flush()
    }
}
try { $status = Start-GtamEntry @entryOptions }
catch {
    $launchError = $_.Exception.Message
    try { $status = Start-GtamEntry -CheckOnly } catch { $status = @{ native=@{state='unavailable';reason=$launchError} } }
}
$result = @{ installed=$true; packageRoot=$PackageRoot; connection=$status }
if ($launchError) { $result.launchError=$launchError }
Write-SetupJson $resultFile $result
$result | ConvertTo-Json -Depth 12
