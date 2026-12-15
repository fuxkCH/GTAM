function Get-ControlProcessExecutable($Process) {
    if ($Process.ExecutablePath) { return $Process.ExecutablePath }
    if (!("GTAM.ControlProcessImage" -as [type])) {
        Add-Type -TypeDefinition @"
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Text;
namespace GTAM {
    public static class ControlProcessImage {
        [DllImport("kernel32.dll", SetLastError=true)]
        private static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
        [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
        private static extern bool QueryFullProcessImageName(IntPtr handle, uint flags, StringBuilder name, ref uint size);
        [DllImport("kernel32.dll", SetLastError=true)]
        private static extern bool GetProcessTimes(IntPtr handle, out long created, out long exited, out long kernel, out long user);
        [DllImport("kernel32.dll")]
        private static extern bool CloseHandle(IntPtr handle);
        public static string Read(int pid, out long created) {
            created=0;
            IntPtr handle=OpenProcess(0x1000, false, pid);
            if (handle==IntPtr.Zero) throw new Win32Exception(Marshal.GetLastWin32Error());
            try {
                long exited, kernel, user;
                if (!GetProcessTimes(handle, out created, out exited, out kernel, out user)) throw new Win32Exception(Marshal.GetLastWin32Error());
                uint size=32768;
                var name=new StringBuilder((int)size);
                if (!QueryFullProcessImageName(handle, 0, name, ref size)) throw new Win32Exception(Marshal.GetLastWin32Error());
                return name.ToString();
            } finally { CloseHandle(handle); }
        }
    }
}
"@ | Out-Null
    }
    [long]$created=0
    try { $image=[GTAM.ControlProcessImage]::Read([int]$Process.ProcessId, [ref]$created) }
    catch { return $null }
    # CIM creation timestamps retain microseconds; compare at that same precision.
    $nativeTicks=[DateTime]::FromFileTimeUtc($created).Ticks
    $expectedTicks=$Process.CreationDate.ToUniversalTime().Ticks
    if (($nativeTicks - ($nativeTicks % 10)) -ne ($expectedTicks - ($expectedTicks % 10))) { throw 'control_owner_process_changed' }
    return $image
}
