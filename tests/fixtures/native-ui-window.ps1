param([Parameter(Mandatory = $true)][string]$Record)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName PresentationFramework, UIAutomationTypes
$form = New-Object Windows.Window
$form.Title = 'Compact native API regression'
$form.ShowInTaskbar = $false; $form.ShowActivated = $false
$form.Width = 400; $form.Height = 200
$panel = New-Object Windows.Controls.StackPanel
$form.Content = $panel
$document = New-Object Windows.Controls.GroupBox
$document.Header = 'Business'
[Windows.Automation.AutomationProperties]::SetAutomationId($document, 'CompactTestDocument')
[void]$panel.Children.Add($document)
$button = New-Object Windows.Controls.Button
$button.Content = 'Resume goal'; $button.Width = 160
$document.Content = $button
$outside = New-Object Windows.Controls.Button
$outside.Content = 'Resume goal'; $outside.Width = 160
[void]$panel.Children.Add($outside)
$script:handle = 0
$button.Add_Click({
    $button.Visibility = 'Collapsed'
    [System.IO.File]::WriteAllText($Record, (@{ window = $script:handle; document = 0; invoked = $true; outsideInvoked = $false } | ConvertTo-Json -Compress))
})
$outside.Add_Click({
    [System.IO.File]::WriteAllText($Record, (@{ window = $script:handle; document = 0; invoked = $false; outsideInvoked = $true } | ConvertTo-Json -Compress))
})
$form.Show()
$helper = New-Object Windows.Interop.WindowInteropHelper($form)
$script:handle = $helper.Handle.ToInt64()
[System.IO.File]::WriteAllText($Record, (@{ window = $script:handle; document = 0; invoked = $false; outsideInvoked = $false } | ConvertTo-Json -Compress))
try { [Windows.Threading.Dispatcher]::Run() } finally { $form.Close() }
