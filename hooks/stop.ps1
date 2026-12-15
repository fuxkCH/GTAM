param([ValidateSet('stop', 'post-model-request')][string]$Mode = 'stop')
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$utf8 = New-Object System.Text.UTF8Encoding($false)
[Console]::InputEncoding = $utf8
[Console]::OutputEncoding = $utf8
try {
    $payload = [Console]::In.ReadToEnd()
    if ([string]::IsNullOrWhiteSpace($payload)) { exit 0 }
    if ($Mode -eq 'post-model-request' -and $env:COMPACT_TRIGGER_DRY_RUN -ne '1') {
        $event = $payload | ConvertFrom-Json
        if ($event.status -ne 'failed') { exit 0 }
    }
    $node = $env:CODEX_MCP_NODE_PATH
    if (-not $node -or -not (Test-Path -LiteralPath $node)) {
        $node = Join-Path $env:USERPROFILE '.cache\codex-runtimes\codex-primary-runtime\dependencies\node\bin\node.exe'
    }
    if (-not (Test-Path -LiteralPath $node)) { $node = (Get-Command node.exe -ErrorAction Stop).Source }
    $worker = Join-Path (Split-Path -Parent $PSScriptRoot) 'bin\recover.cjs'
    $info = New-Object System.Diagnostics.ProcessStartInfo
    $info.FileName = $node
    $info.Arguments = '"' + $worker + '" --' + $Mode
    $info.UseShellExecute = $false
    $info.CreateNoWindow = $true
    $info.RedirectStandardInput = $true
    $info.RedirectStandardOutput = $true
    $info.RedirectStandardError = $true
    $process = [System.Diagnostics.Process]::Start($info)
    $process.StandardInput.Write($payload)
    $process.StandardInput.Close()
    $output = $process.StandardOutput.ReadToEndAsync()
    $errors = $process.StandardError.ReadToEndAsync()
    $process.WaitForExit()
    [void]$output.Result
    [void]$errors.Result
} catch { }
exit 0
