$ErrorActionPreference = 'Stop'
$pluginRoot = Split-Path -Parent $PSScriptRoot
$tempRoot = Join-Path $env:TEMP ('compact-hook-test-' + [Guid]::NewGuid().ToString('N'))
[void][System.IO.Directory]::CreateDirectory($tempRoot)
$configPath = Join-Path $tempRoot 'config.json'
$hookSpec = Get-Content -LiteralPath (Join-Path $pluginRoot 'hooks\hooks.json') -Raw -Encoding UTF8 | ConvertFrom-Json
$shellCommand = Join-Path $tempRoot 'invoke-manifest-command.ps1'
$config = Get-Content -LiteralPath (Join-Path $pluginRoot 'config.defaults.json') -Raw -Encoding UTF8 | ConvertFrom-Json
$config.triggerPatterns = @('TEST_COMPACT_9F21')
$config.stopHookEnabled = $true
$config.postModelRequestHookEnabled = $true
function Save-Config { [System.IO.File]::WriteAllText($configPath, ($config | ConvertTo-Json -Depth 6), (New-Object System.Text.UTF8Encoding($false))) }
function Invoke-Test($Payload, [string]$Event = 'Stop') {
    [System.IO.File]::WriteAllText($shellCommand, $hookSpec.hooks.$Event[0].hooks[0].commandWindows, (New-Object System.Text.UTF8Encoding($false)))
    $resultFile = Join-Path $tempRoot 'dry-run-result.json'
    if (Test-Path -LiteralPath $resultFile) { Remove-Item -LiteralPath $resultFile -Force }
    $info = New-Object System.Diagnostics.ProcessStartInfo
    $info.FileName = Join-Path $PSHOME 'powershell.exe'
    $info.Arguments = '-NoProfile -ExecutionPolicy Bypass -File "' + $shellCommand + '"'
    $info.UseShellExecute = $false
    $info.RedirectStandardInput = $true
    $info.RedirectStandardOutput = $true
    $info.RedirectStandardError = $true
    $info.EnvironmentVariables['COMPACT_TRIGGER_CONFIG'] = $configPath
    $info.EnvironmentVariables['COMPACT_TRIGGER_DATA'] = $tempRoot
    $info.EnvironmentVariables['COMPACT_TRIGGER_DRY_RUN'] = '1'
    $info.EnvironmentVariables['PLUGIN_ROOT'] = $pluginRoot
    $process = [System.Diagnostics.Process]::Start($info)
    $process.StandardInput.Write(($Payload | ConvertTo-Json -Depth 4))
    $process.StandardInput.Close()
    $output = $process.StandardOutput.ReadToEndAsync()
    $errors = $process.StandardError.ReadToEnd()
    $process.WaitForExit()
    if ($process.ExitCode -ne 0) { throw $errors }
    if (-not (Test-Path -LiteralPath (Join-Path $tempRoot 'dry-run-result.json'))) { throw ('Manifest command produced no result. stdout: ' + $output.Result + ' stderr: ' + $errors) }
    return Get-Content -LiteralPath (Join-Path $tempRoot 'dry-run-result.json') -Raw -Encoding UTF8 | ConvertFrom-Json
}
try {
    Save-Config
    $payload = @{ hook_event_name = 'Stop'; session_id = 'originating-session'; last_assistant_message = 'TEST_COMPACT_9F21'; stop_hook_active = $false }
    $result = Invoke-Test $payload
    if ($result.status -ne 'matched' -or $result.sessionId -ne 'originating-session') { throw 'Stop source mismatch' }
    $payload.last_assistant_message = 'done'
    if ((Invoke-Test $payload).status -ne 'no_match') { throw 'Unrelated text matched' }
    $payload.last_assistant_message = 'TEST_COMPACT_9F21'
    $payload.stop_hook_active = $true
    if ((Invoke-Test $payload).status -ne 'recursive') { throw 'Recursive Stop was accepted' }
    $payload.stop_hook_active = $false
    $config.matchMode = 'regex'
    $config.triggerPatterns = @('TEST_COMPACT_[A-Z0-9]+')
    Save-Config
    if ((Invoke-Test $payload).status -ne 'matched') { throw 'Configured regex did not match' }
    $config.enabled = $false
    Save-Config
    if ((Invoke-Test $payload).status -ne 'disabled') { throw 'Disabled hook ran' }
    $config.enabled = $true
    $config.stopHookEnabled = $false
    $config.matchMode = 'contains'
    $config.triggerPatterns = @('TEST_COMPACT_9F21')
    Save-Config
    $failed = @{ hook_event_name = 'PostModelRequest'; session_id = 'failed-source'; turn_id = 'failed-turn'; request_id = 'request-1'; status = 'failed'; error = 'TEST_COMPACT_9F21' }
    $result = Invoke-Test $failed 'PostModelRequest'
    if ($result.status -ne 'matched' -or $result.sessionId -ne 'failed-source') { throw 'Failed request source mismatch' }
    $failed.status = 'completed'
    if ((Invoke-Test $failed 'PostModelRequest').status -ne 'no_match') { throw 'Successful request matched' }
    $failed.status = 'cancelled'
    if ((Invoke-Test $failed 'PostModelRequest').status -ne 'no_match') { throw 'Cancelled request matched' }
    $failed.status = 'failed'
    $failed.error = @{ message = 'TEST_COMPACT_9F21' }
    if ((Invoke-Test $failed 'PostModelRequest').status -ne 'matched') { throw 'Structured request error did not match' }
    $failed.error = 'Unrelated request error'
    if ((Invoke-Test $failed 'PostModelRequest').status -ne 'no_match') { throw 'Unrelated request error matched' }
    $config.exceptionPolicies.auth.enabled = $true
    Save-Config
    $failed.error = @{ code = 'invalid_api_key'; message = 'Credential rejected' }
    if ((Invoke-Test $failed 'PostModelRequest').status -ne 'matched') { throw 'Enabled structured auth event was lost' }
    $config.exceptionPolicies.auth.enabled = $false
    Save-Config
    $failed.error.message = 'TEST_COMPACT_9F21'
    if ((Invoke-Test $failed 'PostModelRequest').status -ne 'auth_disabled') { throw 'Disabled stronger auth event was not identified' }
    $config.exceptionPolicies.network.enabled = $true
    Save-Config
    $failed.error = @{ code = 'ECONNRESET'; message = 'Connection lost' }
    if ((Invoke-Test $failed 'PostModelRequest').status -ne 'matched') { throw 'Enabled structured network event was lost' }
    $failed.hook_event_name = 'Stop'
    if ((Invoke-Test $failed 'PostModelRequest').status -ne 'no_match') { throw 'Wrong named event was accepted' }
    $failed.hook_event_name = 'PostModelRequest'
    $config.postModelRequestHookEnabled = $false
    Save-Config
    $failed.error = 'TEST_COMPACT_9F21'
    if ((Invoke-Test $failed 'PostModelRequest').status -ne 'disabled') { throw 'Disabled request hook ran' }
    'PASS: actual Stop and PostModelRequest launchers, source identity, failed-only matching, structured categories, stronger disabled policy, named events, recursion and independent switches.'
} finally {
    $resolved = [System.IO.Path]::GetFullPath($tempRoot)
    $allowed = [System.IO.Path]::GetFullPath($env:TEMP).TrimEnd('\') + '\'
    if (-not $resolved.StartsWith($allowed, [StringComparison]::OrdinalIgnoreCase)) { throw 'Test cleanup path escaped temporary root' }
    Remove-Item -LiteralPath $resolved -Recurse -Force
}
