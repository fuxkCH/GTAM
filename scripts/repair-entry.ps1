param(
    [Parameter(Mandatory = $true)][string]$EntryDirectory,
    [Parameter(Mandatory = $true)][string]$DataRoot,
    [Parameter(Mandatory = $true)][string]$ConfigFile
)
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object Text.UTF8Encoding($false)
. (Join-Path $PSScriptRoot 'native-control.ps1')
if ($EntryDirectory -ine (Get-GtamEntryDirectory)) { throw 'native_entry_directory_mismatch' }
$installedRoot = Split-Path -Parent $PSScriptRoot
Invoke-GtamEntryLock $EntryDirectory {
    $installation = Read-GtamInstallation $EntryDirectory
    if (!$installation -or $installation.installedRoot -ine $installedRoot -or
        $installation.dataRoot -ine $DataRoot -or $installation.configFile -ine $ConfigFile) {
        throw 'native_agent_installation_mismatch'
    }
    Invoke-GtamEntry $EntryDirectory -RepairOnly | ConvertTo-Json -Compress
}
