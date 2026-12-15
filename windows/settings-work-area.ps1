Add-Type -AssemblyName System.Windows.Forms
$area = [Windows.Forms.Screen]::PrimaryScreen.WorkingArea
@{ width=$area.Width; height=$area.Height } | ConvertTo-Json -Compress
