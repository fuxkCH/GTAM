param(
    [Parameter(Mandatory = $true)][string]$EntryDirectory,
    [Parameter(Mandatory = $true)][string]$UserDataPath,
    [string]$DesktopPath,
    [string]$NativeEntryDirectory,
    # Cold starts on the second host took 53 seconds. Use the installer status budget for retries.
    [ValidateRange(1, 2147483647)][int]$DesktopTimeoutMs = 60000,
    [switch]$AllowNewProfile,
    [switch]$ValidateOnly
)
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object Text.UTF8Encoding($false)
$settings = Get-Content -LiteralPath (Join-Path $EntryDirectory 'control-launcher.json') -Raw -Encoding UTF8 | ConvertFrom-Json
$launcher = (Resolve-Path -LiteralPath (Join-Path $EntryDirectory 'control-launcher.exe')).ProviderPath
$verifier = (Resolve-Path -LiteralPath (Join-Path $EntryDirectory 'verify-control-desktop.cjs')).ProviderPath
$plugin = Split-Path -Parent (Split-Path -Parent $settings.gatewayPath)
$desktop = if ($DesktopPath) { (Resolve-Path -LiteralPath $DesktopPath).ProviderPath } else { Join-Path (Split-Path -Parent (Split-Path -Parent $settings.nativePath)) 'ChatGPT.exe' }
# Reuse the existing desktop profile. A missing profile must be investigated before launching.
$profile = [IO.Path]::GetFullPath($UserDataPath)
if (-not $AllowNewProfile -and !(Test-Path -LiteralPath (Join-Path $profile 'Local State') -PathType Leaf)) { throw '现有 Codex 配置目录无法核验。' }
$running = @(Get-CimInstance Win32_Process -Filter "Name = 'ChatGPT.exe'" | Where-Object { $_.ExecutablePath -ieq $desktop })
if ($ValidateOnly) {
    @{ valid = $true; action = 'validation_only'; desktop = $desktop; userDataPath = $profile; desktopProcessCount = $running.Count } | ConvertTo-Json -Compress
    exit 0
}
if ($running.Count -gt 0) { throw 'Codex 仍在运行，请先从应用菜单正常退出，再运行启动入口。' }
# Process.Start on Windows PowerShell inherits the installer's output pipes. Desktop may
# outlive Setup, so launch with handle inheritance disabled and its own environment block.
if (-not ('GTAM.DesktopStart' -as [type])) {
    Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;
namespace GTAM {
    public static class DesktopStart {
        [StructLayout(LayoutKind.Sequential)]
        private struct StartupInfo {
            public int Size;
            public IntPtr Reserved, Desktop, Title;
            public uint X, Y, XSize, YSize, XChars, YChars, Fill, Flags;
            public ushort ShowWindow, ReservedBytes;
            public IntPtr ReservedPointer, Input, Output, Error;
        }
        [StructLayout(LayoutKind.Sequential)]
        private struct ProcessInfo {
            public IntPtr Process, Thread;
            public int ProcessId, ThreadId;
        }
        [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
        private static extern bool CreateProcess(string application, StringBuilder command, IntPtr processSecurity,
            IntPtr threadSecurity, bool inherit, uint flags, byte[] environment, string directory,
            ref StartupInfo startup, out ProcessInfo process);
        [DllImport("kernel32.dll")] private static extern bool CloseHandle(IntPtr handle);
        public static int Launch(ProcessStartInfo info) {
            var keys = new string[info.EnvironmentVariables.Count];
            info.EnvironmentVariables.Keys.CopyTo(keys, 0);
            Array.Sort(keys, StringComparer.OrdinalIgnoreCase);
            var block = new StringBuilder();
            foreach (string key in keys) block.Append(key).Append('=').Append(info.EnvironmentVariables[key]).Append((char)0);
            byte[] environment = Encoding.Unicode.GetBytes(block.Append((char)0).ToString());
            var command = new StringBuilder().Append('"').Append(info.FileName).Append("\" ").Append(info.Arguments);
            var startup = new StartupInfo { Size = Marshal.SizeOf(typeof(StartupInfo)) };
            ProcessInfo process;
            const uint unicodeEnvironment = 0x400;
            if (!CreateProcess(info.FileName, command, IntPtr.Zero, IntPtr.Zero, false, unicodeEnvironment,
                               environment, info.WorkingDirectory, ref startup, out process))
                throw new Win32Exception(Marshal.GetLastWin32Error());
            CloseHandle(process.Thread);
            CloseHandle(process.Process);
            return process.ProcessId;
        }
    }
}
'@
}
$info = New-Object Diagnostics.ProcessStartInfo
$info.FileName = $desktop
$info.WorkingDirectory = Split-Path -Parent $desktop
$info.UseShellExecute = $false
$info.Arguments = '--user-data-dir="' + $profile + '"'
$info.EnvironmentVariables['CODEX_ELECTRON_USER_DATA_PATH'] = $profile
$info.EnvironmentVariables['CODEX_CLI_PATH'] = $launcher
$info.EnvironmentVariables['CODEX_MCP_NODE_PATH'] = $settings.nodePath
$info.EnvironmentVariables['CODEX_HOME'] = if ($settings.PSObject.Properties['codexHome']) { $settings.codexHome } else { Join-Path $env:USERPROFILE '.codex' }
$info.EnvironmentVariables['COMPACT_TRIGGER_CONFIG'] = if ($settings.PSObject.Properties['configFile']) { $settings.configFile } else { Join-Path $env:USERPROFILE 'plugins/compact-on-trigger/config.json' }
$info.EnvironmentVariables['COMPACT_TRIGGER_DATA'] = if ($settings.PSObject.Properties['dataRoot']) { $settings.dataRoot } else { Join-Path $env:LOCALAPPDATA 'Codex/plugins/compact-on-trigger' }
if ($NativeEntryDirectory) { $info.EnvironmentVariables['GTAM_NATIVE_ENTRY_ROOT']=$NativeEntryDirectory }
foreach ($name in @('CODEX_THREAD_ID','CODEX_MCP_PARENT_PID','CODEX_MCP_PARENT_BINDING','CODEX_DESKTOP_MCP_BINDINGS','CODEX_APP_TOOLS_PIPE_PATH','CODEX_APP_TOOLS_CALLER_HOST_ID')) { $info.EnvironmentVariables.Remove($name) }
$receiptFile = Join-Path $EntryDirectory 'last-start.json'
$receipt = [ordered]@{ started = $false; nativeOwnerVerified = $false; userDataPath = $profile; launcher = $launcher; startedAt = [DateTime]::UtcNow.ToString('o') }
try {
    $desktopPid = [GTAM.DesktopStart]::Launch($info)
    # Creation times are taken from the same WMI representation used by control-owner.ps1.
    $process = Get-CimInstance Win32_Process -Filter ('ProcessId = ' + $desktopPid)
    if (!$process) { throw ('启动进程已退出，未建立原生控制通道。PID=' + $desktopPid) }
    if ($process.ParentProcessId -ne $PID -or $process.ExecutablePath -ine $desktop) { throw 'desktop_entry_identity_changed' }
    $identity = @{ pid = [int]$process.ProcessId; parentPid = [int]$process.ParentProcessId; createdAt = $process.CreationDate.ToUniversalTime().ToString('o'); executable = $process.ExecutablePath }
    $receipt.desktop = $identity
    $request = @{ desktop = $identity; launcherPath = $launcher; nativePath = $settings.nativePath; home = $info.EnvironmentVariables['CODEX_HOME']; timeoutMs = [int]$settings.startupTimeoutMs }
    # A single RPC keeps its own shorter bound. Retry startup until this Desktop is ready.
    $clock = [Diagnostics.Stopwatch]::StartNew()
    $lastReason = 'control_owner_unavailable'
    do {
        $probe = New-Object Diagnostics.ProcessStartInfo
        $probe.FileName = $settings.nodePath
        $probe.Arguments = '"' + $verifier + '"'
        $probe.UseShellExecute = $false
        $probe.CreateNoWindow = $true
        $probe.RedirectStandardInput = $true
        $probe.RedirectStandardOutput = $true
        $probe.RedirectStandardError = $true
        $probe.EnvironmentVariables['GTAM_ENTRY_PLUGIN_ROOT'] = $plugin
        $check = [Diagnostics.Process]::Start($probe)
        $check.StandardInput.Write(($request | ConvertTo-Json -Compress))
        $check.StandardInput.Close()
        $output = $check.StandardOutput.ReadToEndAsync()
        $errors = $check.StandardError.ReadToEndAsync()
        $probeTimeoutMs = [int][Math]::Max(1, $DesktopTimeoutMs - $clock.ElapsedMilliseconds)
        if (!$check.WaitForExit($probeTimeoutMs)) {
            $check.Kill()
            $check.WaitForExit()
            throw '原生控制通道验收超时。'
        }
        $result = $null
        try { $result = $output.Result | ConvertFrom-Json } catch { $lastReason = 'desktop_entry_verification_failed' }
        if ($result -and $result.nativeOwnerVerified -eq $true -and $check.ExitCode -eq 0) {
            $receipt.started = $true
            $receipt.nativeOwnerVerified = $true
            $receipt.owner = $result.owner
            $receipt.agentHandoff = 'pending_original_chat_mcp'
            break
        }
        if ($result -and $result.PSObject.Properties['reason']) { $lastReason = [string]$result.reason }
        if ($lastReason -eq 'desktop_entry_identity_changed') { break }
        Start-Sleep -Milliseconds 250
    } while ($clock.ElapsedMilliseconds -lt $DesktopTimeoutMs)
    if (!$receipt.nativeOwnerVerified) { throw ('原生控制通道未接通：' + $lastReason) }
    $receipt | ConvertTo-Json -Depth 8 -Compress
} catch {
    $receipt.reason = $_.Exception.Message
    throw
} finally {
    $receipt.checkedAt = [DateTime]::UtcNow.ToString('o')
    [IO.File]::WriteAllText($receiptFile, ($receipt | ConvertTo-Json -Depth 8), (New-Object Text.UTF8Encoding($false)))
}
