param()
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$utf8 = New-Object Text.UTF8Encoding($false)
[Console]::InputEncoding = $utf8
[Console]::OutputEncoding = $utf8
$request = [Console]::In.ReadToEnd() | ConvertFrom-Json
$file = [IO.Path]::GetFullPath([string]$request.file)
if ($request.operation -notin @('acquire', 'release')) { throw 'lease_file_invalid_operation' }
if ($request.waitMilliseconds -lt 0 -or $request.waitMilliseconds -gt 3600000) { throw 'lease_file_invalid_wait' }
$directory = [IO.Path]::GetDirectoryName($file)
$cursor = $directory
while ($cursor) {
    if (Test-Path -LiteralPath $cursor) {
        $item = Get-Item -LiteralPath $cursor -Force
        if (-not $item.PSIsContainer -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) { throw 'lease_file_path_redirected' }
    }
    $parent = [IO.Path]::GetDirectoryName($cursor)
    if ($parent -eq $cursor) { break }
    $cursor = $parent
}
[void][IO.Directory]::CreateDirectory($directory)
$sha = [Security.Cryptography.SHA256]::Create()
try { $key = ([BitConverter]::ToString($sha.ComputeHash($utf8.GetBytes($file.ToLowerInvariant())))).Replace('-', '') } finally { $sha.Dispose() }
$mutex = New-Object Threading.Mutex($false, ('Global\GTAM-lease-' + $key))
$held = $false
$temporary = $null
try {
    try { $held = $mutex.WaitOne([int]$request.waitMilliseconds) } catch [Threading.AbandonedMutexException] { $held = $true }
    if (-not $held) { @{ matched = $false } | ConvertTo-Json -Compress; return }
    $exists = Test-Path -LiteralPath $file
    if ($exists) {
        $item = Get-Item -LiteralPath $file -Force
        if ($item.PSIsContainer -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) { throw 'lease_file_path_redirected' }
        try { $current = [IO.File]::ReadAllText($file, $utf8) | ConvertFrom-Json } catch { @{ matched = $false } | ConvertTo-Json -Compress; return }
        $same = $current -and $current.PSObject.Properties['nonce'] -and $current.PSObject.Properties['owner'] -and
            $request.expectedNonce -and $current.nonce -ceq $request.expectedNonce
        foreach ($name in @('pid', 'createdAt', 'parentPid', 'executable')) {
            if (-not $same -or -not $current.owner -or -not $current.owner.PSObject.Properties[$name] -or -not $request.expectedOwner -or
                -not $request.expectedOwner.PSObject.Properties[$name] -or $current.owner.$name -cne $request.expectedOwner.$name) { $same = $false; break }
        }
        if (-not $same) { @{ matched = $false } | ConvertTo-Json -Compress; return }
    }
    if ($request.operation -eq 'release') {
        if ($exists) { [IO.File]::Delete($file) }
        @{ matched = $exists } | ConvertTo-Json -Compress; return
    }
    $temporary = $file + '.' + [Guid]::NewGuid().ToString('N') + '.tmp'
    $stream = New-Object IO.FileStream($temporary, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::None)
    try { $bytes = $utf8.GetBytes(($request.record | ConvertTo-Json -Depth 10 -Compress)); $stream.Write($bytes, 0, $bytes.Length); $stream.Flush($true) } finally { $stream.Dispose() }
    if ($exists) { [IO.File]::Replace($temporary, $file, [NullString]::Value) } else { [IO.File]::Move($temporary, $file) }
    $temporary = $null
    @{ matched = $true } | ConvertTo-Json -Compress
} finally {
    if ($temporary -and (Test-Path -LiteralPath $temporary)) { Remove-Item -LiteralPath $temporary -Force }
    if ($held) { $mutex.ReleaseMutex() }
    $mutex.Dispose()
}
