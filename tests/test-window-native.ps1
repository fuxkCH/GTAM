$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
Add-Type -Path (Join-Path (Split-Path -Parent $PSScriptRoot) 'windows\DirectedInput.cs')
Add-Type @'
using System; using System.Runtime.InteropServices;
public static class TestWindowState {
 [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h,int command);
}
'@
$form = New-Object Windows.Forms.Form
$form.Text = 'Compact on Trigger isolated window regression'
$form.ShowInTaskbar = $false
$handle = $form.Handle
try {
    if ([DirectedInput]::IsWindowVisible($handle)) { throw 'Test window must start hidden.' }
    $foreground = [DirectedInput]::GetForegroundWindow()
    if (-not [DirectedInput]::Show($handle)) { throw 'Hidden test window was not shown.' }
    if ([DirectedInput]::GetForegroundWindow() -ne $foreground) { throw 'Showing the hidden window stole keyboard focus.' }
    [void][TestWindowState]::ShowWindow($handle, 6)
    if (-not [DirectedInput]::IsIconic($handle)) { throw 'Test window was not minimized.' }
    $foreground = [DirectedInput]::GetForegroundWindow()
    if (-not [DirectedInput]::Show($handle)) { throw 'Minimized test window was not restored.' }
    if ([DirectedInput]::GetForegroundWindow() -ne $foreground) { throw 'Restoring the minimized window stole keyboard focus.' }
    if (-not [DirectedInput]::Show($handle)) { throw 'Repeated show failed.' }
    'PASS: production Win32 helper shows hidden windows, restores minimized windows and is idempotent.'
} finally { $form.Close(); $form.Dispose() }
