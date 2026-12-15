Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$scriptFile = Join-Path (Split-Path -Parent $PSScriptRoot) 'bin\settings.cjs'
$candidates = @($env:CODEX_MCP_NODE_PATH, (Join-Path $env:USERPROFILE '.cache\codex-runtimes\codex-primary-runtime\dependencies\node\bin\node.exe'))
$node = $candidates | Where-Object { $_ -and (Test-Path -LiteralPath $_ -PathType Leaf) } | Select-Object -First 1
if (-not $node) { $node = (Get-Command node.exe -ErrorAction Stop).Source }
Start-Process -FilePath $node -ArgumentList @('"' + $scriptFile + '"') -WindowStyle Hidden | Out-Null
