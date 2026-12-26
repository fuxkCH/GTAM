param([Parameter(Mandatory=$true)][string]$Payload, [ValidateRange(1,60)][int]$DurationSeconds=3)
$ErrorActionPreference='Stop'
[Console]::OutputEncoding=New-Object Text.UTF8Encoding($false)
$payloadData=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($Payload)) | ConvertFrom-Json
Add-Type @'
using System.Runtime.InteropServices;
public static class GtamNotificationIdentity {
    [DllImport("shell32.dll", CharSet = CharSet.Unicode)]
    public static extern int SetCurrentProcessExplicitAppUserModelID(string appId);
    [DllImport("shell32.dll")]
    public static extern int GetCurrentProcessExplicitAppUserModelID([MarshalAs(UnmanagedType.LPWStr)] out string appId);
}
'@
# Give GTAM its own notification preference instead of inheriting PowerShell's.
[Runtime.InteropServices.Marshal]::ThrowExceptionForHR([GtamNotificationIdentity]::SetCurrentProcessExplicitAppUserModelID('GTAM'))
$appId=$null
[Runtime.InteropServices.Marshal]::ThrowExceptionForHR([GtamNotificationIdentity]::GetCurrentProcessExplicitAppUserModelID([ref]$appId))
Add-Type -AssemblyName System.Windows.Forms, System.Drawing
$icon=New-Object System.Windows.Forms.NotifyIcon
$timer=New-Object System.Windows.Forms.Timer
try {
    $icon.Icon=[System.Drawing.SystemIcons]::Information
    $icon.Text=if ($payloadData.tip) { [string]$payloadData.tip } else { 'GTAM' }
    $title=[string]$payloadData.title
    $message=[string]$payloadData.message
    $icon.BalloonTipTitle=$title.Substring(0,[Math]::Min(63,$title.Length))
    $icon.BalloonTipText=$message.Substring(0,[Math]::Min(1023,$message.Length))
    $icon.Visible=$true
    $report=[string]$payloadData.report
    $icon.add_BalloonTipClicked({ if (Test-Path -LiteralPath $report -PathType Leaf) { Start-Process -FilePath explorer.exe -ArgumentList ('"'+$report+'"') } }.GetNewClosure())
    # Release the notification and its tray icon after the configured interval.
    $timer.Interval=$DurationSeconds*1000
    $timer.add_Tick({ [System.Windows.Forms.Application]::ExitThread() })
    $timer.Start()
    $icon.ShowBalloonTip($DurationSeconds*1000)
    @{requested=$true;trayVisible=$icon.Visible;appId=$appId;durationSeconds=$DurationSeconds} | ConvertTo-Json -Compress
    [System.Windows.Forms.Application]::Run()
} finally { $timer.Stop();$timer.Dispose();$icon.Visible=$false;$icon.Dispose() }
