$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
$root = Split-Path -Parent $PSScriptRoot
$tokens = $null
$parseErrors = $null
$ast = [Management.Automation.Language.Parser]::ParseFile((Join-Path $root 'windows\command.ps1'), [ref]$tokens, [ref]$parseErrors)
if ($parseErrors.Count) { throw 'Windows command script did not parse.' }
# Exercise the actual production guards with changing system input.
Add-Type @'
using System;
public static class DirectedInput {
  public static int Reads;
  public static bool ForegroundInCodex=true;
  public static string Opened;
  public static bool OpenResult=true;
  public static bool DesktopAvailable() { return true; }
  public static uint LastInputTick() { Reads++; return 11; }
  public static uint InputIdleMilliseconds() { Reads++; return 0; }
  public static bool Open(string executable) { Opened=executable; return OpenResult; }
  public static IntPtr GetForegroundWindow() { return new IntPtr(1); }
  public static uint GetWindowThreadProcessId(IntPtr h,out uint pid) { pid=ForegroundInCodex?123u:999u;return 1; }
}
public sealed class UiSignal : IDisposable {
  public static int Waits,Disposals;
  public UiSignal(object root) {}
  public bool Wait(int milliseconds) { Waits++; return true; }
  public void Dispose() { Disposals++; }
}
'@
foreach ($name in @('Assert-Target', 'Get-Value')) {
    $function = $ast.Find({ param($node) $node -is [Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq $name }, $true)
    if ($null -eq $function) { throw ('Actual guard not found: ' + $name) }
    Invoke-Expression $function.Extent.Text
}
function Get-Title { return $script:title }
$script:title = 'Business'
$appIds = @(123)
$request = [pscustomobject]@{ action = 'resume-state'; title = 'Business'; inputIdleMs = 2000 }
$inputTick = 10
Assert-Target
if ([DirectedInput]::Reads -ne 0) { throw 'Resume still queries user input.' }
$script:title = 'Another'
try { Assert-Target; throw 'Wrong chat accepted.' } catch { if ($_.Exception.Message -ne 'selected_chat_changed') { throw } }
$script:title = 'Business'
$request.action = 'open-compact-menu'
foreach ($inCodex in @($true,$false)) {
    [DirectedInput]::ForegroundInCodex = $inCodex
    [DirectedInput]::Reads = 0
    Assert-Target
    if ([DirectedInput]::Reads -ne 0) { throw 'Non-text key activity was used to block Compact.' }
}
$receiptGuard = $ast.Find({ param($node) $node -is [Management.Automation.Language.IfStatementAst] -and $node.Extent.Text.StartsWith('if ($request.PSObject.Properties.Name -contains ''expectedInputTick'')') }, $true)
$request | Add-Member -NotePropertyName expectedInputTick -NotePropertyValue 10
$inputTick = 11
$inputInCodex = $true
if ($null -ne $receiptGuard) { Invoke-Expression $receiptGuard.Extent.Text }
$script:composerText = ''
$script:composer = New-Object PSObject
$script:composer | Add-Member ScriptMethod GetCurrentPattern { param($pattern) return [pscustomobject]@{Current=[pscustomobject]@{Value=$script:composerText}} }
function Get-Composer { return $script:composer }
$emptyGuard = $ast.Find({ param($node) $node -is [Management.Automation.Language.IfStatementAst] -and $node.Clauses[0].Item1.Extent.Text -eq "(Get-Value) -ne ''" }, $true)
if ($null -eq $emptyGuard) { throw 'Actual pre-send draft guard not found.' }
foreach ($empty in @('', [string][char]10)) { $script:composerText=$empty; Invoke-Expression $emptyGuard.Extent.Text }
$script:composerText = 'Existing user draft'
try { Invoke-Expression $emptyGuard.Extent.Text; throw 'Actual draft was accepted.' } catch { if ($_.Exception.Message -ne 'draft_present') { throw } }
'PASS: non-text key activity never blocks Compact or Goal resume; actual drafts and wrong chat identity remain protected.'
# Execute the actual missing-window activation branch with an event-driven fake.
$branch = $ast.Find({ param($node) $node -is [Management.Automation.Language.IfStatementAst] -and $node.Extent.Text.StartsWith('if ($request.action -eq ''show'' -and $windows.Count -eq 0)') }, $true)
if ($null -eq $branch) { throw 'Actual window activation branch not found.' }
$body = $branch.Clauses[0].Item2.Extent.Text
$body = $body.Substring(1, $body.Length - 2)
$appIds = @(123)
function Get-Process { param($Id) return [pscustomobject]@{Path='verified-codex.exe'} }
function Get-CodexWindows { if ([UiSignal]::Waits -eq 0) { return ,@() }; return ,@([IntPtr]1234) }
$request = [pscustomobject]@{action='show'; timeoutMs=1000}
$signal = $null
Invoke-Expression $body
if ([DirectedInput]::Opened -ne 'verified-codex.exe' -or [UiSignal]::Waits -ne 1 -or [UiSignal]::Disposals -ne 1 -or $windows[0] -ne [IntPtr]1234 -or -not $reopened) { throw 'Closed-window activation or event wait failed.' }
[DirectedInput]::OpenResult = $false
try { Invoke-Expression $body; throw 'Activation failure accepted.' } catch { if ($_.Exception.Message -ne 'codex_window_activation_failed') { throw } } finally { if ($null -ne $signal) { $signal.Dispose() } }
'PASS: closed-window activation targets the verified executable, waits on an event and rejects activation failure.'
