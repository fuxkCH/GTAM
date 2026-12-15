param([Parameter(Mandatory=$true)][string]$Payload, [ValidateRange(1,60)][int]$DurationSeconds=12)
$ErrorActionPreference='Stop'
[Console]::OutputEncoding=New-Object Text.UTF8Encoding($false)
$payloadData=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($Payload)) | ConvertFrom-Json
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
    # Twelve seconds lets the user read the result without retaining a tray
    # process indefinitely. Windows controls the actual notification display.
    $timer.Interval=$DurationSeconds*1000
    $timer.add_Tick({ [System.Windows.Forms.Application]::ExitThread() })
    $timer.Start()
    $icon.ShowBalloonTip($DurationSeconds*1000)
    @{requested=$true;trayVisible=$icon.Visible} | ConvertTo-Json -Compress
    [System.Windows.Forms.Application]::Run()
} finally { $timer.Stop();$timer.Dispose();$icon.Visible=$false;$icon.Dispose() }
