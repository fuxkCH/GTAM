param([long]$Window = 0, [long]$DocumentHandle = 0)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
$source = Join-Path (Split-Path -Parent $PSScriptRoot) 'windows/command.ps1'
$tokens = $null; $errors = $null
$ast = [Management.Automation.Language.Parser]::ParseFile($source, [ref]$tokens, [ref]$errors)
if ($errors.Count) { throw 'Native UI script must parse.' }
foreach ($name in @('Get-LocalizedNames', 'Test-CompactName', 'Find-Name', 'Get-Document', 'Get-Title', 'Get-Renderer', 'Get-CompactItem', 'Get-ResumeButton', 'Get-ResumeDialog', 'Invoke-ResumeGoal', 'Assert-Target', 'Wait-Ui')) {
    $function = $ast.Find({ param($node) $node -is [Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq $name }, $true)
    if ($null -eq $function) { throw ('Missing native UI function: ' + $name) }
    Invoke-Expression $function.Extent.Text
}
if ($Window -ne 0) {
    Add-Type -Path (Join-Path (Split-Path -Parent $PSScriptRoot) 'windows/DirectedInput.cs')
    Add-Type -Path (Join-Path (Split-Path -Parent $PSScriptRoot) 'windows/UiSignal.cs') -ReferencedAssemblies ([System.Windows.Automation.AutomationElement].Assembly.Location), ([System.Windows.Automation.ControlType].Assembly.Location)
    $root = [System.Windows.Automation.AutomationElement]::FromHandle([IntPtr]$Window)
    $condition = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::AutomationIdProperty, 'CompactTestDocument')
    $script:document = $root.FindFirst([System.Windows.Automation.TreeScope]::Descendants, $condition)
    function Get-Document { return $script:document }
    function Get-Title { return 'Business' }
    $request = [pscustomobject]@{ title = 'Business'; timeoutMs = 5000 }
    $foreground = [DirectedInput]::GetForegroundWindow()
    if ($foreground -eq [IntPtr]$Window) { throw 'Regression host unexpectedly has foreground focus.' }
    $signal = New-Object UiSignal($root)
    try {
        try { [void](Get-ResumeButton $script:document) } catch {
            $found = @($script:document.FindAll([System.Windows.Automation.TreeScope]::Subtree, [System.Windows.Automation.Condition]::TrueCondition) | ForEach-Object { @{name=$_.Current.Name; type=$_.Current.ControlType.ProgrammaticName; hidden=$_.Current.IsOffscreen; enabled=$_.Current.IsEnabled} })
            throw ('background_controls: ' + ($found | ConvertTo-Json -Compress))
        }
        $result = Invoke-ResumeGoal
        if (-not $result.commandAttempted -or $result.method -ne 'UIAutomation.InvokePattern') { throw 'Native invocation was not confirmed.' }
        $after = [DirectedInput]::GetForegroundWindow()
        if ($after -ne $foreground -and $after -ne [IntPtr]$Window) { throw 'Native invocation selected an unrelated window.' }
        @{ ok = $true; background = $true; foregroundUnchanged = ($after -eq $foreground); providerActivatedTarget = ($after -eq [IntPtr]$Window); method = $result.method } | ConvertTo-Json -Compress
    } finally { $signal.Dispose() }
    exit 0
}
function Item([string]$Name, $Type, [bool]$Enabled = $true, [bool]$Offscreen = $false) {
    return [pscustomobject]@{ Current = [pscustomobject]@{ Name = $Name; ControlType = $Type; IsEnabled = $Enabled; IsOffscreen = $Offscreen } }
}
$script:documents = @()
$root = New-Object PSObject
$root | Add-Member ScriptMethod FindAll { param($scope, $condition) return $script:documents }
foreach ($invalid in @(@(), @((Item 'Business' ([System.Windows.Automation.ControlType]::Document)), (Item 'Other' ([System.Windows.Automation.ControlType]::Document))))) {
    $script:documents = $invalid
    try { [void](Get-Document); throw 'Ambiguous or missing document accepted.' } catch { if ($_.Exception.Message -notin @('chat_document_unavailable', 'chat_document_not_unique')) { throw } }
}
$script:documents = @((Item 'Business' ([System.Windows.Automation.ControlType]::Document)), (Item 'Hidden' ([System.Windows.Automation.ControlType]::Document) $true $true))
if ((Get-Document).Current.Name -ne 'Business') { throw 'Visible document was not selected.' }
$script:document = $script:documents[0]
function Get-Document { return $script:document }
Add-Type @'
using System;
public static class DirectedInput {
 public static bool Within=true,Visible=true,Enabled=true;
 public static string ClassName(IntPtr handle) { return "Chrome_RenderWidgetHostHWND"; }
 public static bool IsChild(IntPtr parent,IntPtr child) { return Within && parent.ToInt64()==100; }
 public static bool IsWindowVisible(IntPtr handle) { return Visible; }
 public static bool IsWindowEnabled(IntPtr handle) { return Enabled; }
}
'@
$script:document.Current | Add-Member NativeWindowHandle 10
$windows = @([IntPtr]100)
$request = [pscustomobject]@{title='Business'}
if ((Get-Renderer).ToInt64() -ne 10) { throw 'The selected document renderer was not selected.' }
$script:document.Current.Name = 'Other'
try { [void](Get-Renderer); throw 'Renderer from a switched chat accepted.' } catch { if ($_.Exception.Message -ne 'selected_chat_changed') { throw } }
$script:document.Current.Name = 'Business'
foreach ($property in @('Within','Visible','Enabled')) {
    if ($property -eq 'Within') { [DirectedInput]::Within = $false }
    if ($property -eq 'Visible') { [DirectedInput]::Visible = $false }
    if ($property -eq 'Enabled') { [DirectedInput]::Enabled = $false }
    try { [void](Get-Renderer); throw 'Unavailable or unrelated renderer accepted.' } catch { if ($_.Exception.Message -ne 'codex_renderer_unavailable') { throw } }
    [DirectedInput]::Within = $true; [DirectedInput]::Visible = $true; [DirectedInput]::Enabled = $true
}
if ('恢复目标' -notin (Get-LocalizedNames 'Resume goal') -or '恢復目標' -notin (Get-LocalizedNames 'Resume goal')) { throw 'Missing localized Goal buttons.' }
if (-not (Test-CompactName '压缩此聊天的上下文') -or -not (Test-CompactName '壓縮此對話的上下文')) { throw 'Missing localized Compact options.' }
if (-not (Test-CompactName '压缩此聊天的上下文（已使用 34%）') -or -not (Test-CompactName '精簡此對話的脈絡（已滿 100%）')) { throw 'Missing Compact option with usage.' }
if (Test-CompactName '压缩此聊天的上下文并合并') { throw 'Unrelated Compact suffix accepted.' }
$localizedScope = [pscustomobject]@{}
$localizedScope | Add-Member ScriptMethod FindAll { param($scope,$condition) return $condition.GetConditions().Value }
$matchesByName = Find-Name 'Resume goal' $localizedScope
if ($matchesByName.Count -ne 3 -or '恢复目标' -notin $matchesByName -or 'Resume goal' -notin $matchesByName) { throw 'Expected one query for all localized names.' }
if (Test-CompactName '压缩并合并') { throw 'Unrelated compression action accepted.' }
$script:named = @(); $script:scopeRead = $null
function Find-Name([string]$Name, $Scope = $root) { $script:scopeRead = $Scope; return ,$script:named }
$script:options = @()
$list = Item 'Slash commands' ([System.Windows.Automation.ControlType]::List)
$list | Add-Member ScriptMethod FindAll { param($scope,$condition) return $script:options }
$script:named = @($list)
foreach ($invalid in @(@(), @((Item 'Compact this chat' ([System.Windows.Automation.ControlType]::ListItem)), (Item 'Other' ([System.Windows.Automation.ControlType]::ListItem))), @((Item 'Compact this chat' ([System.Windows.Automation.ControlType]::ListItem) $false)), @((Item 'Compact this chat' ([System.Windows.Automation.ControlType]::ListItem) $true $true)), @((Item 'Delete chat' ([System.Windows.Automation.ControlType]::ListItem))))) {
    $script:options = $invalid
    try { [void](Get-CompactItem); throw 'Invalid Compact option accepted.' } catch { if ($_.Exception.Message -ne 'compact_option_not_unique') { throw } }
}
$script:options = @((Item 'Compact this chat' ([System.Windows.Automation.ControlType]::ListItem)))
if ((Get-CompactItem).Current.Name -ne 'Compact this chat') { throw 'Valid Compact option was refused.' }
if (-not [object]::ReferenceEquals($script:scopeRead, $script:document)) { throw 'Compact lookup escaped selected document.' }
$script:named = @((Item 'Resume paused goal?' ([System.Windows.Automation.ControlType]::Window)))
try { [void](Get-ResumeDialog); throw 'Ambiguous dialogs accepted.' } catch { if ($_.Exception.Message -ne 'resume_confirmation_not_unique') { throw } }
foreach ($invalid in @(@(), @((Item 'Resume goal' ([System.Windows.Automation.ControlType]::Button)), (Item 'Resume goal' ([System.Windows.Automation.ControlType]::Button))), @((Item 'Resume goal' ([System.Windows.Automation.ControlType]::Button) $false)), @((Item 'Resume goal' ([System.Windows.Automation.ControlType]::Button) $true $true)))) {
    $script:named = $invalid
    try { [void](Get-ResumeButton $script:document); throw 'Invalid resume button accepted.' } catch { if ($_.Exception.Message -ne 'resume_button_not_unique') { throw } }
}
$script:named = @((Item 'Resume goal' ([System.Windows.Automation.ControlType]::Button)))
[void](Get-ResumeButton $script:document)
if (-not [object]::ReferenceEquals($script:scopeRead, $script:document)) { throw 'Resume button escaped the selected document.' }
# Exercise the real confirmation flow, with another same-named button outside the dialog.
$script:stage = 0; $script:invocations = 0
$script:dialog = Item 'Resume paused goal?' ([System.Windows.Automation.ControlType]::Window)
$script:pattern = New-Object PSObject
$script:pattern | Add-Member ScriptMethod Invoke { $script:stage++; $script:invocations++ }
$script:button = Item 'Resume goal' ([System.Windows.Automation.ControlType]::Button)
$script:button | Add-Member ScriptMethod GetCurrentPattern { param($pattern) return $script:pattern }
function Get-ResumeButton($Scope) {
    if ($script:stage -eq 0 -and -not [object]::ReferenceEquals($Scope, $script:document)) { throw 'Primary resume escaped document.' }
    if ($script:stage -eq 1 -and -not [object]::ReferenceEquals($Scope, $script:dialog)) { throw 'Confirmation escaped dialog.' }
    return $script:button
}
function Get-ResumeDialog { if ($script:stage -eq 1) { return $script:dialog }; return $null }
function Assert-Target { if ($script:wrongChat) { throw 'selected_chat_changed' } }
function Wait-Ui($Predicate) { if (-not (& $Predicate)) { throw 'UI state was not observed.' } }
$script:wrongChat = $false
$result = Invoke-ResumeGoal
if ($script:invocations -ne 2 -or -not $result.confirmationInvoked) { throw 'Exact confirmation was not invoked once.' }
$script:stage = 0; $script:invocations = 0; $script:wrongChat = $true
try { [void](Invoke-ResumeGoal); throw 'Changed chat accepted.' } catch { if ($_.Exception.Message -ne 'selected_chat_changed') { throw } }
if ($script:invocations -ne 0) { throw 'Changed chat was invoked.' }
$script:stage = 1; $script:wrongChat = $false
try { [void](Invoke-ResumeGoal); throw 'Pre-existing confirmation accepted without an owned invocation.' } catch { if ($_.Exception.Message -ne 'resume_confirmation_already_open') { throw } }
if ($script:invocations -ne 0) { throw 'A pre-existing confirmation was invoked.' }
'PASS: production native selectors reject ambiguity, disabled/hidden controls, scope confirmations and protect changed chats.'
