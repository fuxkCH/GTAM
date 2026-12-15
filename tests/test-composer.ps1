$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
$source = Join-Path (Split-Path -Parent $PSScriptRoot) 'windows\command.ps1'
$tokens = $null
$parseErrors = $null
$ast = [Management.Automation.Language.Parser]::ParseFile($source, [ref]$tokens, [ref]$parseErrors)
if ($parseErrors.Count) { throw 'Windows command script did not parse.' }
$function = $ast.Find({ param($node) $node -is [Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq 'Get-Composer' }, $true)
if ($null -eq $function) { throw 'Actual composer selector was not found.' }
Invoke-Expression $function.Extent.Text
function Get-Document { return $null }
function Find-Name([string]$Name) {
    if ($Name -ne 'Work with Codex') { throw 'Unexpected selector name.' }
    return ,$script:items
}
function Candidate([string]$Id, $Type, [bool]$Enabled = $true, [bool]$Offscreen = $false) {
    return [pscustomobject]@{ Id = $Id; Current = [pscustomobject]@{ ControlType = $Type; IsEnabled = $Enabled; IsOffscreen = $Offscreen } }
}
$edit = [System.Windows.Automation.ControlType]::Edit
$script:items = @((Candidate 'actual-composer' $edit), (Candidate 'label' ([System.Windows.Automation.ControlType]::Text)), (Candidate 'hidden' $edit $true $true), (Candidate 'disabled' $edit $false))
if ((Get-Composer).Id -ne 'actual-composer' -or $script:composerMatches -ne 1) { throw 'Visible enabled composer was not selected.' }
foreach ($itemsToReject in @(@(), @((Candidate 'first' $edit), (Candidate 'second' $edit)))) {
    $script:items = $itemsToReject
    $rejected = $false
    try { [void](Get-Composer) } catch { if ($_.Exception.Message -ne 'composer_not_unique') { throw }; $rejected = $true }
    if (-not $rejected) { throw 'Missing or ambiguous composer was accepted.' }
}

$readiness = $ast.Find({ param($node) $node -is [Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq 'Wait-DocumentReady' }, $true)
if ($null -eq $readiness) { throw 'Target document readiness gate was not found.' }
Invoke-Expression $readiness.Extent.Text
function Get-Document {
    if ($script:state -eq 'missing') { throw 'chat_document_unavailable' }
    $name = switch ($script:state) { old { 'Other' } target { 'Target' } main { 'Main' } }
    return [pscustomobject]@{ Current = [pscustomobject]@{ Name = $name } }
}
function Get-Renderer([bool]$AllowAnyTitle = $false) {
    $document = Get-Document
    if (-not $AllowAnyTitle -and $document.Current.Name -cne $request.title) { throw 'selected_chat_changed' }
    if (-not $script:rendererReady) { throw 'codex_renderer_unavailable' }
    return 1
}
function Find-Name([string]$Name) {
    if ($Name -ne 'Work with Codex') { throw 'Unexpected selector name.' }
    $script:composerLookups++
    if (-not $script:composerReady) { return @() }
    return ,$script:items
}
function Reset-Readiness([string]$State, [bool]$RendererReady, [bool]$ComposerReady) {
    $script:items = @((Candidate 'ready-composer' $edit))
    $script:state = $State
    $script:rendererReady = $RendererReady
    $script:composerReady = $ComposerReady
    $script:waits = 0
    $script:composerLookups = 0
    $script:request = [pscustomobject]@{ timeoutMs = 5000; title = 'Target' }
    $script:signal = New-Object psobject
    $script:signal | Add-Member ScriptMethod Wait {
        $script:waits++
        if ($script:state -eq 'missing') { $script:state = 'main'; $script:rendererReady = $true }
        elseif ($script:state -eq 'old') { $script:state = 'target'; $script:rendererReady = $true }
        elseif ($script:state -eq 'target' -and -not $script:composerReady) { $script:composerReady = $true }
    }
}
Reset-Readiness 'missing' $false $false
Wait-DocumentReady $false $false
if ($script:waits -ne 1 -or $script:composerLookups -ne 0) { throw 'Codex main renderer was not awaited before targeting a chat.' }
Reset-Readiness 'old' $false $false
Wait-DocumentReady $true $true
if ($script:waits -ne 2 -or $script:composerLookups -ne 2) { throw 'Target chat and composer were not awaited before UI selection.' }
'PASS: the main Codex renderer and target chat are awaited; composer lookup only begins after the target document appears.'
