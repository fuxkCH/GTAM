param(
    [Parameter(Mandatory = $true)][string]$OutputDirectory,
    [string]$NodePath,
    [string]$NativePath,
    [switch]$BinaryOnly,
    # Same initial 15-second window as uiTimeoutSeconds; also bounds owned-process shutdown.
    [ValidateRange(1, 2147483647)][int]$StartupTimeoutMs = 15000
)
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object Text.UTF8Encoding($false)
$sourceRoot = Split-Path -Parent $PSScriptRoot
if (-not $BinaryOnly) {
    $node = (Resolve-Path -LiteralPath $NodePath -ErrorAction Stop).ProviderPath
    $native = (Resolve-Path -LiteralPath $NativePath -ErrorAction Stop).ProviderPath
    if (!(Test-Path -LiteralPath $node -PathType Leaf) -or !(Test-Path -LiteralPath $native -PathType Leaf)) { throw 'Node and native CLI must be existing files.' }
}
[void][IO.Directory]::CreateDirectory([IO.Path]::GetFullPath($OutputDirectory))
$output = (Resolve-Path -LiteralPath $OutputDirectory).ProviderPath
$executable = Join-Path $output 'control-launcher.exe'
$configuration = Join-Path $output 'control-launcher.json'
if ((Test-Path -LiteralPath $executable) -or (Test-Path -LiteralPath $configuration)) { throw 'Candidate launcher already exists; choose a new output directory.' }
$temporary = Join-Path $output ('control-launcher-build-' + [Guid]::NewGuid().ToString('N') + '.exe')
$compiler = Join-Path $env:SystemRoot 'Microsoft.NET/Framework64/v4.0.30319/csc.exe'
$createdExecutable = $false
$createdConfiguration = $false
try {
    $diagnostics = & $compiler /nologo /target:exe /reference:System.Web.Extensions.dll (('/out:' + $temporary)) (Join-Path $sourceRoot 'windows/control-launcher.cs') 2>&1 | Out-String
    if ($LASTEXITCODE -ne 0) { throw ('Candidate launcher compile failed: ' + $diagnostics) }
    Move-Item -LiteralPath $temporary -Destination $executable -ErrorAction Stop
    $createdExecutable = $true
    if ($BinaryOnly) { @{ executable=$executable; binaryOnly=$true } | ConvertTo-Json -Compress; return }
    $settings = @{ nodePath = $node; gatewayPath = (Join-Path $sourceRoot 'bin/control-gateway.cjs'); nativePath = $native; startupTimeoutMs = $StartupTimeoutMs } | ConvertTo-Json
    $stream = [IO.File]::Open($configuration, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::None)
    $createdConfiguration = $true
    try { $bytes = [Text.Encoding]::UTF8.GetBytes($settings + [char]10); $stream.Write($bytes, 0, $bytes.Length) } finally { $stream.Dispose() }
    @{ executable = $executable; configuration = $configuration; installedCliModified = $false; globalEnvironmentModified = $false } | ConvertTo-Json -Compress
} catch {
    if ($createdConfiguration) { Remove-Item -LiteralPath $configuration -Force }
    if ($createdExecutable) { Remove-Item -LiteralPath $executable -Force }
    throw
} finally {
    if (Test-Path -LiteralPath $temporary) { Remove-Item -LiteralPath $temporary -Force }
}
