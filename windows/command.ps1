Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"
[Console]::InputEncoding = New-Object System.Text.UTF8Encoding($false)
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
$request = [Console]::In.ReadToEnd() | ConvertFrom-Json
$attempted = $false
$ownedCommand = ""
$signal = $null
$root = $null
$inputTick = $null
$inputInCodex = $null
$composerMatches = $null
$inputSent = $false
$cleanupConfirmed = $false
try {
    Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
    Add-Type -Path (Join-Path $PSScriptRoot 'DirectedInput.cs')
    if (-not [DirectedInput]::DesktopAvailable()) { throw 'interactive_desktop_unavailable' }
    Add-Type -Path (Join-Path $PSScriptRoot 'UiSignal.cs') -ReferencedAssemblies ([System.Windows.Automation.AutomationElement].Assembly.Location), ([System.Windows.Automation.ControlType].Assembly.Location)
    $appIds = @(Get-Process -Name ChatGPT -ErrorAction Stop | Where-Object { $_.Path -match '[\\/]OpenAI\.Codex_' } | Select-Object -ExpandProperty Id)
    function Get-CodexWindows {
        return ,@([DirectedInput]::Windows() | Where-Object {
            [uint32]$owner = 0
            [void][DirectedInput]::GetWindowThreadProcessId($_, [ref]$owner)
            $owner -in $appIds -and [DirectedInput]::ClassName($_) -eq 'Chrome_WidgetWin_1' -and [DirectedInput]::GetWindow($_, 4) -eq [IntPtr]::Zero -and [DirectedInput]::WindowTitle($_) -ne ''
        })
    }
    $windows = Get-CodexWindows
    $reopened = $false
    if ($request.action -eq 'show' -and $windows.Count -eq 0) {
        $executables = @(Get-Process -Id $appIds | Select-Object -ExpandProperty Path -Unique)
        if ($executables.Count -ne 1) { throw 'codex_process_not_unique' }
        # Subscribe before application activation so creation cannot be missed.
        $signal = New-Object UiSignal([System.Windows.Automation.AutomationElement]::RootElement)
        if (-not [DirectedInput]::Open($executables[0])) { throw 'codex_window_activation_failed' }
        $reopened = $true
        $deadline = [DateTime]::UtcNow.AddMilliseconds($request.timeoutMs)
        while (($windows = Get-CodexWindows).Count -eq 0) {
            $remaining = [int]($deadline - [DateTime]::UtcNow).TotalMilliseconds
            if ($remaining -le 0) { throw 'codex_window_activation_timeout' }
            [void]$signal.Wait($remaining)
        }
        $signal.Dispose()
        $signal = $null
    }
    if ($windows.Count -ne 1) { throw 'codex_window_not_unique' }
    if ($request.action -eq 'show') {
        $wasHidden = -not [DirectedInput]::IsWindowVisible($windows[0])
        $wasMinimized = [DirectedInput]::IsIconic($windows[0])
        if (-not [DirectedInput]::Show($windows[0])) { throw 'codex_window_not_ready' }
        @{ ok = $true; windowShown = $wasHidden; windowRestored = $wasMinimized; windowReopened = $reopened; windowId = 'w-' + $windows[0].ToInt64() } | ConvertTo-Json -Compress
        exit 0
    }
    if (-not [DirectedInput]::IsWindowVisible($windows[0]) -or [DirectedInput]::IsIconic($windows[0])) { throw 'codex_window_not_ready' }
    $root = [System.Windows.Automation.AutomationElement]::FromHandle($windows[0])
    function Get-LocalizedNames([string]$Name) {
        # Desktop and GTAM can use different languages.
        $Name
        switch -CaseSensitive ($Name) {
            'Work with Codex'     { '和 Codex 一起工作', '與 Codex 協作' }
            'Slash commands'      { '斜杠命令', '正斜線指令' }
            'Resume goal'         { '恢复目标', '恢復目標' }
            'Resume goal?'        { '恢复目标？', '恢復目標？' }
            'Resume paused goal?' { '恢复已暂停的目标吗？', '要繼續已暫停的目標嗎？' }
        }
    }
    function Test-CompactName([string]$Name) {
        return $Name.StartsWith('Compact ') -or $Name -match '^(压缩此聊天的上下文(（已使用 \d+%）)?|壓縮此對話的上下文|精簡此對話的脈絡（已滿 \d+%）)$'
    }
    function Find-Name([string]$Name, $Scope = $root) {
        [System.Windows.Automation.Condition[]]$conditions = foreach ($label in Get-LocalizedNames $Name) {
            [System.Windows.Automation.PropertyCondition]::new([System.Windows.Automation.AutomationElement]::NameProperty, $label)
        }
        $condition = $conditions[0]
        if ($conditions.Count -gt 1) { $condition = [System.Windows.Automation.OrCondition]::new($conditions) }
        return ,@($Scope.FindAll([System.Windows.Automation.TreeScope]::Descendants, $condition))
    }
    function Get-Document {
        $condition = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::AutomationIdProperty, 'RootWebArea')
        $documents = @($root.FindAll([System.Windows.Automation.TreeScope]::Descendants, $condition) | Where-Object { $_.Current.ControlType -eq [System.Windows.Automation.ControlType]::Document -and $_.Current.IsEnabled -and -not $_.Current.IsOffscreen })
        if ($documents.Count -eq 0) { throw 'chat_document_unavailable' }
        if ($documents.Count -ne 1) { throw 'chat_document_not_unique' }
        return $documents[0]
    }
    function Get-Renderer([bool]$AllowAnyTitle = $false) {
        $element = Get-Document
        if (-not $AllowAnyTitle -and $element.Current.Name -cne $request.title) { throw 'selected_chat_changed' }
        while ($null -ne $element) {
            $handle = [IntPtr]$element.Current.NativeWindowHandle
            if ($handle -ne [IntPtr]::Zero -and [DirectedInput]::ClassName($handle) -eq 'Chrome_RenderWidgetHostHWND') {
                if (-not [DirectedInput]::IsChild($windows[0], $handle) -or -not [DirectedInput]::IsWindowVisible($handle) -or -not [DirectedInput]::IsWindowEnabled($handle)) { throw 'codex_renderer_unavailable' }
                return $handle
            }
            if ($handle -eq $windows[0]) { break }
            $element = [System.Windows.Automation.TreeWalker]::RawViewWalker.GetParent($element)
        }
        throw 'codex_renderer_unavailable'
    }
    function Get-Composer {
        $found = @((Find-Name 'Work with Codex' (Get-Document)) | Where-Object { $_.Current.ControlType -eq [System.Windows.Automation.ControlType]::Edit -and $_.Current.IsEnabled -and -not $_.Current.IsOffscreen })
        $script:composerMatches = $found.Count
        if ($found.Count -ne 1) { throw 'composer_not_unique' }
        return $found[0]
    }
    function Get-Value {
        $value = (Get-Composer).GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern).Current.Value
        # Chromium's empty multiline textfield exposes one structural newline.
        if ($value -eq [string][char]10 -or $value -eq ([string][char]13 + [char]10)) { return '' }
        return $value
    }
    function Get-Title {
        return (Get-Document).Current.Name
    }
    function Get-CompactItem {
        $lists = @((Find-Name 'Slash commands' (Get-Document)) | Where-Object { $_.Current.ControlType -eq [System.Windows.Automation.ControlType]::List -and $_.Current.IsEnabled -and -not $_.Current.IsOffscreen })
        if ($lists.Count -ne 1) { throw 'compact_menu_not_unique' }
        $condition = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::ListItem)
        $items = @($lists[0].FindAll([System.Windows.Automation.TreeScope]::Descendants, $condition))
        if ($items.Count -ne 1 -or -not (Test-CompactName $items[0].Current.Name) -or -not $items[0].Current.IsEnabled -or $items[0].Current.IsOffscreen) { throw 'compact_option_not_unique' }
        return $items[0]
    }
    function Get-ResumeButton($Scope) {
        $buttons = @((Find-Name 'Resume goal' $Scope) | Where-Object { $_.Current.ControlType -eq [System.Windows.Automation.ControlType]::Button -and $_.Current.IsEnabled -and -not $_.Current.IsOffscreen })
        if ($buttons.Count -ne 1) { throw 'resume_button_not_unique' }
        return $buttons[0]
    }
    function Get-ResumeDialog {
        $dialogs = @(@((Find-Name 'Resume paused goal?')) + @((Find-Name 'Resume goal?')) | Where-Object { $_.Current.ControlType -eq [System.Windows.Automation.ControlType]::Window -and $_.Current.IsEnabled -and -not $_.Current.IsOffscreen })
        if ($dialogs.Count -gt 1) { throw 'resume_confirmation_not_unique' }
        if ($dialogs.Count -eq 1) { return $dialogs[0] }
        return $null
    }
    function Invoke-ResumeGoal {
        Assert-Target
        if ($null -ne (Get-ResumeDialog)) { throw 'resume_confirmation_already_open' }
        $button = Get-ResumeButton (Get-Document)
        $pattern = $button.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern)
        Assert-Target
        $script:attempted = $true
        $pattern.Invoke()
        Wait-Ui {
            if ($null -ne (Get-ResumeDialog)) { return $true }
            $buttons = @((Find-Name 'Resume goal' (Get-Document)) | Where-Object { $_.Current.ControlType -eq [System.Windows.Automation.ControlType]::Button -and $_.Current.IsEnabled -and -not $_.Current.IsOffscreen })
            return $buttons.Count -eq 0
        }
        Assert-Target
        $dialog = Get-ResumeDialog
        $confirmed = $false
        if ($null -ne $dialog) {
            $confirmation = Get-ResumeButton $dialog
            $pattern = $confirmation.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern)
            Assert-Target
            $pattern.Invoke()
            $confirmed = $true
        }
        return @{ ok = $true; commandAttempted = $true; action = 'resume'; method = 'UIAutomation.InvokePattern'; confirmationInvoked = $confirmed }
    }
    function Test-CodexInput {
        [uint32]$inputOwner = 0
        [void][DirectedInput]::GetWindowThreadProcessId([DirectedInput]::GetForegroundWindow(), [ref]$inputOwner)
        return $inputOwner -in $appIds
    }
    function Assert-Target {
        if (-not [DirectedInput]::DesktopAvailable()) { throw 'interactive_desktop_unavailable' }
        if ((Get-Title) -cne $request.title) { throw 'selected_chat_changed' }
    }
    function Wait-Ui([scriptblock]$Predicate) {
        $deadline = [DateTime]::UtcNow.AddMilliseconds($request.timeoutMs)
        while (-not (& $Predicate)) {
            Assert-Target
            $remaining = [int]($deadline - [DateTime]::UtcNow).TotalMilliseconds
            if ($remaining -le 0) { throw 'ui_confirmation_timeout' }
            [void]$signal.Wait($remaining)
        }
    }
    function Wait-DocumentReady([bool]$Target, [bool]$RequireComposer) {
        $deadline = [DateTime]::UtcNow.AddMilliseconds($request.timeoutMs)
        $lastReason = 'chat_document_unavailable'
        while ($true) {
            try {
                $document = Get-Document
                if ($Target -and $document.Current.Name -cne $request.title) {
                    $lastReason = 'selected_chat_changed'
                } else {
                    if ($Target) { [void](Get-Renderer) } else { [void](Get-Renderer $true) }
                    if ($RequireComposer) { [void](Get-Composer) }
                    return
                }
            } catch {
                $reason = $_.Exception.Message
                if ($reason -notin @('chat_document_unavailable', 'chat_document_not_unique', 'selected_chat_changed', 'codex_renderer_unavailable', 'composer_not_unique')) { throw }
                $lastReason = $reason
            }
            $remaining = [int]($deadline - [DateTime]::UtcNow).TotalMilliseconds
            if ($remaining -le 0) { throw $lastReason }
            [void]$signal.Wait($remaining)
        }
    }
    function Clear-OwnedSlash {
        Assert-Target
        if ((Find-Name 'Slash commands').Count -gt 0) {
            if (-not [DirectedInput]::Dismiss((Get-Renderer))) { throw 'menu_dismissal_unknown' }
            Wait-Ui { try { [void](Get-Value); return $true } catch { return $false } }
        }
        Assert-Target
        $currentValue = Get-Value
        if ($currentValue -eq '') { return }
        if ($currentValue -cne $ownedCommand) { throw 'owned_command_changed' }
        (Get-Composer).SetFocus()
        Assert-Target
        if ((Get-Value) -cne $ownedCommand) { throw 'owned_command_changed' }
        (Get-Composer).GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern).SetValue('')
        Wait-Ui { (Get-Value) -eq '' }
    }
    if ($request.action -in @('wait-main', 'wait-target')) {
        $signal = New-Object UiSignal($root)
        $target = $request.action -eq 'wait-target'
        Wait-DocumentReady $target ([bool]($target -and $request.requireComposer))
        @{ ok = $true; mainReady = -not $target; targetReady = $target; title = Get-Title; composerMatches = $composerMatches } | ConvertTo-Json -Compress
        exit 0
    }
    if ($request.action -eq 'resume-goal') {
        $signal = New-Object UiSignal($root)
        Invoke-ResumeGoal | ConvertTo-Json -Compress
        exit 0
    }
    $inputTick = if ($request.action -eq 'resume-state') { $null } else { [DirectedInput]::LastInputTick() }
    $inputInCodex = if ($request.action -eq 'resume-state') { $false } else { Test-CodexInput }
    if ($request.action -eq 'check-composer') { Assert-Target; [void](Get-Renderer) }
    $value = if ($request.action -in @('inspect', 'check-composer', 'open-compact-menu')) { Get-Value } else { '' }
    if ($request.action -in @('inspect', 'check-composer')) {
        @{ ok = $true; title = Get-Title; hasDraft = ($value -ne ''); idleMs = [DirectedInput]::InputIdleMilliseconds(); inputTick = $inputTick; inputInCodex = $inputInCodex; windowId = 'w-' + $windows[0].ToInt64() } | ConvertTo-Json -Compress
        exit 0
    }
    Assert-Target
    if ($value -ne '') { throw 'draft_present' }
    $signal = New-Object UiSignal($root)
    if ($request.action -eq 'open-compact-menu') {
        if ((Find-Name 'Slash commands').Count -ne 0) { throw 'command_menu_already_open' }
        (Get-Composer).SetFocus()
        Assert-Target
        if ((Get-Value) -ne '') { throw 'draft_present' }
        $ownedCommand = '/'
        $inputSent = $true
        if (-not [DirectedInput]::Slash((Get-Renderer))) { throw 'slash_delivery_failed' }
        # The popup removes the composer from Chromium's accessible tree.
        # Observe its listbox here; the hidden composer cannot be queried.
        Wait-Ui { (Find-Name 'Slash commands').Count -eq 1 }
        Assert-Target
        $ownedCommand = '/compact'
        if (-not [DirectedInput]::Filter((Get-Renderer))) { throw 'filter_delivery_failed' }
        Wait-Ui {
            $lists = Find-Name 'Slash commands'
            if ($lists.Count -ne 1) { return $false }
            $condition = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::ListItem)
            $items = $lists[0].FindAll([System.Windows.Automation.TreeScope]::Descendants, $condition)
            return $items.Count -eq 1 -and (Test-CompactName $items[0].Current.Name)
        }
        Assert-Target
        @{ ok = $true; menuOpened = $true; inputTick = $inputTick; title = Get-Title; ownedCommand = $ownedCommand; commandAttempted = $false } | ConvertTo-Json -Compress
    } elseif ($request.action -in @('compact-menu-state', 'activate-compact-menu')) {
        [void](Get-CompactItem)
        Assert-Target
        if ($request.action -eq 'activate-compact-menu') {
            if (-not ($request.PSObject.Properties.Name -contains 'expectedInputTick')) { throw 'owned_menu_receipt_required' }
            $renderer = Get-Renderer
            Assert-Target
            $attempted = $true
            if (-not [DirectedInput]::ActivateCompact($renderer)) { throw 'compact_delivery_unknown' }
            Wait-Ui { (Find-Name 'Slash commands').Count -eq 0 -and (Get-Value) -eq '' }
            @{ ok = $true; commandAttempted = $true; action = 'compact' } | ConvertTo-Json -Compress
        } else {
            @{ ok = $true; menuOpened = $true; inputTick = $inputTick; title = Get-Title; commandAttempted = $false } | ConvertTo-Json -Compress
        }
    } elseif ($request.action -eq 'cancel-compact-menu') {
        if (-not ($request.PSObject.Properties.Name -contains 'expectedInputTick')) { throw 'owned_menu_receipt_required' }
        if (-not ($request.PSObject.Properties.Name -contains 'expectedOwnedCommand') -or $request.expectedOwnedCommand -notin @('/', '/compact')) { throw 'owned_menu_receipt_required' }
        $ownedCommand = $request.expectedOwnedCommand
        Clear-OwnedSlash
        $cleanupConfirmed = $true
        @{ ok = $true; cleanupConfirmed = $true; commandAttempted = $false } | ConvertTo-Json -Compress
    } elseif ($request.action -eq 'resume-state') {
        Wait-Ui {
            $buttons = @((Find-Name 'Resume goal') | Where-Object { $_.Current.ControlType -eq [System.Windows.Automation.ControlType]::Button })
            return $buttons.Count -eq 0 -or (Find-Name 'Resume paused goal?').Count -gt 0 -or (Find-Name 'Resume goal?').Count -gt 0
        }
        $confirmation = if ((Find-Name 'Resume paused goal?').Count -gt 0) { 'Resume paused goal?' } elseif ((Find-Name 'Resume goal?').Count -gt 0) { 'Resume goal?' } else { $null }
        @{ ok = $true; confirmationTitle = $confirmation } | ConvertTo-Json -Compress
    } else { throw 'unknown_action' }
} catch {
    $reason = $_.Exception.Message
    if (-not $attempted -and $ownedCommand -and $null -ne $root) {
        try {
            Clear-OwnedSlash
            $cleanupConfirmed = $true
        } catch { }
    }
    @{ ok = $false; reason = $reason; commandAttempted = $attempted; safeToRetry = (-not $attempted -and (-not $inputSent -or $cleanupConfirmed)); inputTick = $inputTick; inputInCodex = $inputInCodex; composerMatches = $composerMatches; cleanupConfirmed = $cleanupConfirmed } | ConvertTo-Json -Compress
    exit 1
} finally { if ($null -ne $signal) { $signal.Dispose() } }
