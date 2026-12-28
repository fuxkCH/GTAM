<!-- identity:start -->
# GTAM

**Goal-task automatic management**

**Goal 任务自动管理**

Automatic exception handling, IQ testing, and pause/resume control for Codex Goal-mode tasks.

Codex Goal 模式任务的异常接管、自动化智商测试与任务启停。

GTAM monitors interrupted and running Goals, tests the model in a separate chat using the target task's model and reasoning level, and controls the original Goal according to the result.

GTAM 监测中断及运行中的 Goal，使用目标任务相同的模型和推理档位在独立聊天中答题，根据测试结果控制原 Goal。
<!-- identity:end -->

<!-- behavior:start -->
## Use cases / 应用场景

You carefully write an implementation plan and hand it to Codex in Goal mode before bed, expecting to wake up to the results. Less than half an hour later, an intermittent network or upstream-service error, such as HTTP 503, 429, or 502, stops the Goal. In the morning, you discover that the task has been sitting idle all night.

你认真仔细地把实施计划写好，睡觉前交给 Codex 以 Goal 模式执行，以为明早起来收成果。实际上，执行没半小时就因偶发的网络或上游服务错误（如 503、429、502）导致 Goal 停下来了，早上一起来直接傻眼，任务已经空等了一整夜。

Or the Goal finishes, but the model's reasoning quality has dropped and the result is a mess.

又或者 Goal 做完了，但是因为模型降智，做出来一塌糊涂。

GTAM automatically takes over exception handling and runs IQ tests, pausing Goals when the test calls for it and resuming interrupted Goals when recovery checks pass.

GTAM 就是自动接管异常，自动测智商，让 Goal 该停则停，不该停就不能停。

## Features / 功能

- Stop hooks, failed-request hooks, and startup/periodic scans detect matching interruptions. Context, network, authentication, and service/rate-limit events have separate matching rules and actions.

  Stop Hook、失败请求 Hook、启动及定时扫描共同发现匹配的中断。上下文、网络、鉴权、服务故障及限流各自配置匹配规则和处理动作。

- Context recovery can run compaction and the IQ test in parallel. After a passing result, GTAM rechecks the original Goal before resuming it. For network and service errors, GTAM resumes the original Goal first and waits for a model response before testing.

  上下文恢复可并行压缩和独立答题，答题通过后复核原 Goal 再恢复。遇到网络或服务故障时，GTAM 先恢复原 Goal，确认模型有响应后再答题。

- Periodic IQ inspection tests running Goals. A failed test pauses the affected Goal, and a later passing test can resume a Goal paused by GTAM.

  智商巡检定期测试运行中的 Goal。测试失败时暂停对应 Goal，后续测试通过后可恢复由 GTAM 暂停的 Goal。

- Native pause/resume controls address the Goal bound to a chat's `threadId`. The Windows installer includes an independent background Agent and a stable Codex launcher.

  原生暂停及恢复按聊天的 `threadId` 控制当前绑定的 Goal。Windows 安装器包含独立后台 Agent 和稳定的 Codex 启动入口。

- Settings support Simplified Chinese, Traditional Chinese, and English. Event settings default to tabs and can switch to collapsible cards. The action bar stays at the bottom of the window.

  设置支持简体中文、繁體中文和英文。事件处理默认使用分组 Tab，可切换为折叠卡片，操作栏固定在窗口底部。

- Recovery logs are saved in the corresponding project's root directory. After an IQ test produces a validated answer, GTAM saves its result, rechecks the temporary chat's registered ownership, and deletes it through the native control channel. Cleanup is confirmed by the native response and removal from the chat index. Failed deletion keeps the chat and its audit record.

  恢复日志保存在对应项目的根目录。独立答题得到有效结果后，GTAM 先保存结果、复核临时聊天的登记归属，再通过原生控制通道删除，并以原生回执和会话索引移除确认清理完成。删除失败时保留聊天及审计记录。
<!-- behavior:end -->

<!-- quick-start:start -->
<!-- readme:quick-start -->
## Installation and use / 安装与使用

GTAM 1.9.3 requires 64-bit Windows and the Codex desktop application. The installer bundles Node.js 24.24.0 and uses Windows PowerShell. The settings popup uses Microsoft Edge. Download the installer and its SHA-256 file from the Release page.

GTAM 1.9.3 需要 64 位 Windows 和 Codex 桌面应用。安装器内置 Node.js 24.24.0，使用系统自带的 Windows PowerShell，设置弹窗使用 Microsoft Edge。请从 Release 页面下载安装器及其 SHA-256 校验文件。

[Download GTAM 1.9.3](https://github.com/fuxkCH/GTAM/releases/tag/v1.9.3)

[下载 GTAM 1.9.3](https://github.com/fuxkCH/GTAM/releases/tag/v1.9.3)

### Install and connect / 安装与接通

1. Save your work, quit Codex from its application menu, and run `GTAM-1.9.3-Setup.exe`. Select the installer language in the upper-right corner and start installation. Existing settings are preserved on reinstall or upgrade.

   保存工作，从应用菜单退出 Codex，运行 `GTAM-1.9.3-Setup.exe`。在安装器右上角选择语言并开始安装，重装及升级保留已有设置。

2. When the installer launches Codex, open Settings → Hooks, review GTAM, and grant Hook trust. Return to the installer and wait for the connection check to finish.

   安装器自动启动 Codex 时，打开“设置 → Hooks”，审阅并信任 GTAM。返回安装器，等待本轮连接检查结束。

3. Quit Codex normally, then click the installer's launch-and-check button. You can also use the GTAM Codex shortcut in the Start menu. Open and keep a chat loaded so the MCP handoff and AppTools checks can complete.

   正常退出 Codex，再点击安装器“启动并检查”。也可使用开始菜单“Codex（GTAM）”入口启动。打开并保持一个聊天，等待 MCP 交接和 AppTools 检查完成。

4. Check the five connection indicators. Native control, chat handoff, and AppTools should be `connected`, the Agent should be `running`, and Hook trust should be `trusted`. If a check is still pending, follow the installer guidance and use its connection-check button.

   核对五项连接状态。原生连接、聊天交接和 AppTools 应为 `connected`，Agent 应为 `running`，Hook 信任应为 `trusted`。若仍在等待，按安装器提示操作并点击“检查连接”。

5. Open the full GTAM settings popup from the plugin's settings entry, or ask Codex to open GTAM settings through `gtam_settings_open_popup`. Review the IQ test and inspection settings, configure the events you want to handle, and save your changes.

   从插件设置入口打开 GTAM 完整设置弹窗，也可在聊天中请求通过 `gtam_settings_open_popup` 打开。核对智商测试及巡检设置，配置需要接管的事件，并保存更改。

Cold-start connection checks allow up to 60 seconds. If Codex replaces its background service during startup, checks retry for up to 15 seconds. After launch-and-check, the installer automatically rechecks chat handoff and AppTools for up to 3 minutes.

冷启动连接检查最多等待 60 秒。若 Codex 在启动时更换后台服务，检查会在 15 秒内重试。“启动并检查”后，安装器会在 3 分钟内自动复查聊天交接和 AppTools。

### Chat scope / 会话范围

Under Triggers → Chat scope, **Handle Goal-mode chats only** is on by default. **Maximum days since a chat stopped** defaults to 30 and accepts a positive integer. The time starts at the end of the chat's last stopped turn. Hooks, startup scans, periodic scans, retries and IQ inspection use the same scope. Existing configurations inherit these defaults, and an explicitly saved off value is preserved.

在“触发机制 → 会话范围”中，**仅处理 Goal 模式会话**默认开启，**最长停止时间（天）**默认 30，接受正整数。从会话最后一次停止的轮次结束时算起，Hook、启动扫描、定时扫描、重试和智商巡检共用这一范围。旧配置自动继承这两个默认值，显式保存的关闭值会保留。

Archived and deleted chats are excluded before processing and checked again before desktop navigation and control commands. Their pending recovery tasks leave the retry queue. An expired task also stops retrying. A later stop in the same chat is evaluated using its own current evidence. If chat metadata is temporarily unavailable, GTAM waits for a later scan.

已归档或删除的会话在处理前跳过，桌面跳转和控制命令前再次核验，对应待处理任务退出重试队列。超龄任务也停止重试，同一会话之后再次停止时，使用新的实际证据重新判断。会话元数据暂时无法读取时，等待后续扫描复核。

![Chat scope settings / 会话范围设置](packaging/screenshots/chat-scope-settings.png)

The screenshot shows the running settings page with an isolated default configuration.

截图来自使用隔离默认配置实际运行的设置页面。

### Recover from service errors / 服务故障恢复

Enable PostModelRequest monitoring under Triggers. Under Event handling, enable network or service/rate-limit handling and select its resume-and-test action. Review the question, expected answer, and answer timeout under IQ test, then save. Each independent test makes a model request.

在“触发机制”开启“监听 PostModelRequest”，在“事件处理”启用“网络断连”或“服务故障 / 限流”，选择恢复连通后答题的动作。在“智商测试”核对题目、预期答案和答题等待上限后保存。每次独立答题都会产生模型请求。

GTAM waits 1 second after confirming a failed request and a `blocked` Goal, then resumes the original Goal. New model output or a new tool call confirms connectivity before the independent IQ test starts. A connectivity timeout, failed test or rapid service relapse pauses the resumed Goal and schedules the whole sequence again. Service retries wait one base interval after the first failure, then double up to 15 minutes. With the default 300-second base interval, waits are 5, 10, 15 and 15 minutes. Reaching the default 3-attempt round limit schedules another round. Retry timing survives process restarts. Network retries use their configured backoff, with a default maximum of one hour.

GTAM 在确认请求失败且原 Goal 为 `blocked` 后，首次等待 1 秒，先恢复原 Goal。新模型输出或新工具调用确认连通后，再开始独立答题。连通超时、答题未通过或服务很快再次失败时，暂停本次恢复的 Goal，定时重试整个流程。服务故障首次失败等待一个基础间隔，之后连续失败将等待翻倍，最长 15 分钟。默认基础间隔为 300 秒，后续依次等待 5、10、15、15 分钟。达到默认每轮 3 次的上限后继续安排下一轮，重试计时跨进程重启保留。网络类别采用其配置的退避参数，默认最长等待一小时。

Starting in 1.9.1, changing the model or reasoning level keeps the same Goal's recovery in progress. Network recovery retains retry deadlines and confirmed control receipts, and IQ results from the previous model settings are replaced with a fresh test. An existing network-recovery test is reconciled using its original model settings before the new test starts. Context recovery can also match its recorded failure behind empty interrupted turns after a model change. Periodic scans can resume older network recoveries marked as changed after checking the current Goal, project, failure and control receipts. Completed Goals, manual pauses, changed projects and unknown command results retain their control checks.

从 1.9.1 起，同一 Goal 变更模型或推理档位时，恢复任务继续执行。网络恢复保留重试期限及已确认的控制回执，并按当前模型重新答题；已有网络恢复测试先按原模型设置核对结果，再开始新测试。上下文恢复在模型变化后也能接续空中断轮次之前已记录的故障。定时扫描还可重新核实当前 Goal、项目、故障及控制回执，接续旧版标记为“状态已变化”的网络恢复任务。已完成 Goal、人工暂停、项目变化及发送结果未知继续遵循相应控制检查。

HTTP 429 and 500–599 statuses use service/rate-limit handling, including common request-error text such as `HTTP 502` and `503 Service Unavailable`. Network handling includes HTTP 408, `stream disconnected before completion`, and 401/403 errors with an unclear cause. Explicit invalid keys, permission failures and exhausted balance or quota require user action and only notify. A 429 with `insufficient_quota` uses the quota category. Stop hooks match configured rules against the last assistant reply. PostModelRequest hooks and periodic scans also inspect failed-request evidence.

HTTP 429、500～599 归入服务故障或限流，也识别 `HTTP 502`、`503 Service Unavailable` 等常见请求错误文字。网络类别覆盖 HTTP 408、`stream disconnected before completion` 和原因不明确的 401/403。明确的密钥失效、权限不足、余额或配额耗尽仅通知用户处理。429 携带 `insufficient_quota` 时归入配额类别。Stop Hook 根据配置规则匹配最后一条助手回复，PostModelRequest Hook 和定时扫描也检查失败请求证据。

For `stream disconnected before completion` without a more specific error code, enable **Network disconnection**. GTAM recognizes this request error automatically. To also match shorter messages or Stop replies, add `["stream disconnected"]` once in that category. The first matching category controls handling, even when disabled.

遇到没有更具体错误码的 `stream disconnected before completion`，开启**网络断连**即可自动识别该请求错误。要同时匹配较短的报错或 Stop 收到的助手回复，在网络断连里填写一次 `["stream disconnected"]` 即可。GTAM 按首个命中类别处理，该类关闭时就停止处理。

Native control has priority. When the native route confirms that a command was never sent, an available unlocked desktop can provide a UI fallback. An unknown send result is reconciled before another attempt. Locked-screen control requires a working native route.

原生通道优先。原生明确确认命令未发送时，可在已解锁且可交互的桌面通过 UI 兜底。发送结果未知时先核对结果，再决定后续操作。锁屏控制需要原生通道可用。

### Compact recovery in 1.5.1 / 1.5.1 压缩恢复修复

An older `model_test_creation_unknown` record allows subsequent IQ-test requests to proceed. On the next scan, the same Goal first tries to recover its previous test. If its creation remains unknown, GTAM starts a new test attempt. A test with a confirmed chat ID continues using that chat. Recovery requires a passing answer and a fresh check of the original Goal, budget, progress, and compaction result.

历史的 `model_test_creation_unknown` 记录允许后续智商测试请求继续执行。同一 Goal 在下一轮扫描时先尝试找回原测试，创建结果仍无法确认时启动新一次测试。已有精确会话 ID 的测试继续使用原会话。答题通过后还需复核原 Goal、预算、累计进度和压缩结果，才会恢复 Goal。

A wrong answer, missing reply, failed test turn or test timeout can be retried on the next scan after compaction. A separate failure to delete the temporary test chat preserves that chat and its audit while allowing a later test attempt.

压缩后的答题错误、无回复、测试轮次失败或超时可在下一次扫描重新尝试。临时测试聊天删除失败时保留聊天及审计记录，后续测试仍可继续。

### Windows notifications in 1.6.0 / 1.6.0 Windows 通知

GTAM 1.6.0 uses its own Windows notification identity. Under Triggers → Notifications, set the auto-dismiss time to 1–60 seconds, with a default of 3 seconds. Check the GTAM sender under Windows Settings → System → Notifications to enable its notifications and banners. Recovery results remain available through `查看恢复状态.cmd` and the project's `Goal恢复失败记录.md` after the banner disappears.

GTAM 1.6.0 使用独立的 Windows 通知身份。在“触发机制 → 通知”中设置自动消失时间，可选 1–60 秒，默认 3 秒。可在 Windows“设置 → 系统 → 通知”中找到 GTAM，开启它的通知与横幅。横幅消失后，恢复结果仍可通过 `查看恢复状态.cmd` 和项目内的 `Goal恢复失败记录.md` 查看。

### Per-chat event history in 1.8.0 / 1.8.0 会话右栏事件记录

In the chat's right-hand panel, add a tab and select **Open → GTAM test results**. One table combines Hook and IQ test records in three columns, Event, Time and Result. The newest ten events appear first, and earlier events expand below. IQ results include the actual answer, such as “Answer 21: Passed”. Missing replies and invalid tests appear as Incomplete. Time uses the system time zone and records when the test or Hook finishes, including a failed attempt. Hook event labels show captured error codes or names, such as `503` or `rate_limit_exceeded`. Hover over a Hook row to see its original Hook name. Requests without a recognized code use the “Model request” label. Hook completion history starts after installing 1.8.0.

在会话右栏新增标签页，点击 **Open → GTAM 测试记录**。Hook 与智商测试合并在一张表中，三列统一为“事件、时间、结果”。默认倒序显示最近十条，更早记录可展开。智商测试显示实际答案，例如“答案 21：通过”，无回复和无效测试显示为未完成。时间采用系统时区，记录测试或 Hook 本次处理结束的时刻，失败时也记录判定失败的时间。Hook 事件优先显示捕获的错误码或名称，例如 `503`、`rate_limit_exceeded`，悬浮可查看原始 Hook 名称。没有识别到错误码的模型请求显示为“模型请求”。Hook 完成历史从安装 1.8.0 后开始记录。

Starting in 1.8.1, a new Hook record identifies a disabled category, for example “Network disconnection disabled”. If a rule matches but recovery conditions are unmet, the result says so. Older entries keep their original status.

从 1.8.1 起，命中已关闭的类别时，新的 Hook 记录会标明类别名称，例如“网络断连已关闭”。规则命中但恢复条件不足时显示“已匹配，未满足恢复条件”。历史记录保留原有状态。

Starting in 1.9.2, only failed `PostModelRequest` events enter Hook history. Successful, cancelled and status-missing requests are filtered before recording. Failed requests retain their rule-matching and processing results.

从 1.9.2 起，仅失败的 `PostModelRequest` 事件进入 Hook 历史。成功、取消及缺少状态的请求在记录前过滤。失败请求继续记录规则匹配与处理结果。

The panel refreshes local history every three seconds while visible and keeps older events expanded during refresh. Select the same entry to reopen a closed tab. Codex supplies the current `threadId`, and history remains on disk across restarts and upgrades. Opening the panel reads local records without making a model request. The first recorded test also opens `GTAM-test-results.md` in the chat's right-side file panel. The file uses the same combined history and is updated by subsequent tests and Hook completions.

面板可见时每三秒读取最新本地记录，刷新时保留较早记录的展开状态，关闭后可点击同一入口重开。Codex 提供当前 `threadId`，记录跨重启及升级保留。打开面板直接读取本地记录，无需模型请求。首次有测试记录时，也会在对应会话右侧文件面板打开 `GTAM-test-results.md`，文件采用相同的合并记录，后续测试和 Hook 处理完成时更新文件。

The Open entry screenshot comes from the Codex desktop acceptance chat. The event-history screenshot shows the current MCP App running in Edge with an isolated test host and sample events.

Open 入口截图来自 Codex 桌面验收会话。事件记录截图来自 Edge 中运行的当前 MCP App，使用隔离测试宿主与样本事件。

![Open entry / Open 区域入口](packaging/screenshots/test-results-open.png)

![Combined event history / 合并事件记录](packaging/screenshots/event-results-panel.png)

### Settings, upgrades, and removal / 设置、升级与卸载

The settings popup has five tabs for triggers, event handling, IQ tests, IQ inspection, and logs. General execution settings control shared waiting limits. Each event category owns its matching rules and actions. Tabs and collapsible cards preserve the current category and unsaved input when switching layouts. Native detailed settings can be expanded, and both settings interfaces use the same local configuration.

设置弹窗分为“触发机制、事件处理、智商测试、智商巡检、日志”五个页签。通用执行设置控制共用等待上限，各类事件分别管理匹配规则和动作。分组 Tab 与折叠卡片切换时保留当前类别和未保存输入。原生详细设置可展开，两种设置界面共用同一份本机配置。

Run the newer installer to upgrade. It checks old plugin processes and recovery locks, saves configuration and task-state snapshots, and switches versions after active recovery work has drained. The independent Agent maintains writable Codex shortcuts and rediscovers Codex after Store updates. If an update changes native interfaces, a compatible GTAM version is required. Uninstall through Windows Installed apps or `GTAM-Setup.exe --uninstall` in the installation directory. User configuration and recovery records are retained.

升级时运行新版安装器。安装器先核对旧插件进程及恢复锁，待恢复任务排空后保存配置和任务状态快照，再切换版本。独立 Agent 维护可写的 Codex 快捷方式，并在商店升级后重新定位 Codex。若升级改变原生接口，需要兼容的 GTAM 版本。卸载可使用 Windows“已安装的应用”，或运行安装目录中的 `GTAM-Setup.exe --uninstall`。用户配置和恢复记录会保留。

### Build from source / 从源码构建

On Windows x64, install Git and Python 3.11 or later. The build also uses Windows PowerShell and the system .NET Framework 4.x 64-bit C# compiler. Clone the source and open its working directory.

在 Windows x64 上安装 Git 和 Python 3.11 或更高版本。构建还会使用系统 Windows PowerShell 和 .NET Framework 4.x 的 64 位 C# 编译器。克隆源码并进入工作目录。

```powershell
git clone --branch master https://github.com/fuxkCH/GTAM.git
cd GTAM
```

Double-click the BAT build script. It reads the version from `.codex-plugin/plugin.json`, checks the settings UI, and creates the distribution ZIP, installer EXE, and SHA-256 files. The first build downloads and verifies Node.js 24.24.0, and later builds reuse `dist/cache/`. For offline builds, place the official `node-v24.24.0-win-x64.zip` in the project root.

双击 BAT 构建脚本。脚本从 `.codex-plugin/plugin.json` 读取版本，检查设置界面，生成分发 ZIP、安装 EXE 及 SHA-256 文件。首次构建下载并校验 Node.js 24.24.0，后续复用 `dist/cache/`。离线构建可提前将官方 `node-v24.24.0-win-x64.zip` 放在项目根目录。

[Open the BAT build script](scripts/生成安装器.bat)

[打开 BAT 构建脚本](scripts/生成安装器.bat)

The output is saved under `dist/release/GTAM-1.9.3-windows-x64/`. Repeated builds append `-2`, `-3`, and further suffixes to the output directory. The BAT window shows the actual installer path and checksum. The following command also builds the installer from the repository root.

成品保存在 `dist/release/GTAM-1.9.3-windows-x64/` 下。同版本重复构建时，目录依次追加 `-2`、`-3` 等后缀。BAT 窗口显示实际安装器路径及摘要，也可在仓库根目录执行以下命令构建。

```powershell
python -X utf8 scripts/build-installer.py --release
```

For manual ZIP installation, extract the package to a permanent directory and run `Install.ps1`. This route needs Node.js 24 on the host. The EXE installer includes its own runtime and performs the setup automatically.

手动 ZIP 安装时，将压缩包解压至长期保留的位置，运行 `Install.ps1`。该方式需要本机 Node.js 24。EXE 安装器自带运行环境并自动完成安装。

### Development checks / 开发验证

Check the generated settings UI and run the isolated source regressions from the repository root. Some native acceptance checks require a Windows interactive desktop or the matching Codex runtime.

在仓库根目录检查生成的设置界面，并运行隔离源码回归。部分原生验收依赖 Windows 交互桌面或配套 Codex 运行环境。

```powershell
node scripts/build-settings-ui.cjs --check
node --require ./tests/fixtures/no-personal-config.cjs --test --test-concurrency=1 tests/*.test.cjs
```

To open settings directly from a source checkout, run the following command.

从源码工作目录直接打开设置，可执行以下命令。

```powershell
node bin/settings.cjs
```
<!-- quick-start:end -->

<!-- configuration:start -->
<!-- readme:configuration -->
## Configuration / 配置

Distribution defaults come from `config.defaults.json`. Periodic scans and running-Goal IQ inspection are enabled by default. Stop and PostModelRequest hooks, network recovery, and service-error recovery must be enabled as needed. Trigger texts start empty. The independent test uses the built-in question and expected answer, which can be edited in settings. Context recovery tests after compaction. Network and service recovery test after resuming the Goal and confirming connectivity.

分发默认值来自 `config.defaults.json`。定时扫描和运行中 Goal 的智商巡检默认开启。Stop、PostModelRequest Hook、网络恢复及服务故障恢复按需启用，各类触发文本初始为空。独立答题使用内置题目和预期答案，可在设置中修改。上下文恢复在压缩后答题，网络及服务恢复在恢复 Goal 并确认连通后答题。

| Field / 字段 | Type / 类型 | Default / 默认值 | Purpose / 用途 |
| --- | --- | --- | --- |
| `enabled` | boolean | `true` | Plugin switch<br>插件总开关 |
| `stopHookEnabled` / `postModelRequestHookEnabled` | boolean / boolean | `false` / `false` | Stop and failed-request hooks<br>Stop 与失败请求监听 |
| `scanEnabled` / `scanIntervalSeconds` | boolean / number | `true` / `300` | Startup and periodic scans, interval in seconds<br>启动及定时扫描，间隔单位秒 |
| `goalModeOnly` | boolean | `true` | Limit processing to current Goal-mode chats<br>仅处理当前 Goal 模式会话 |
| `maxFailureAgeDays` | integer | `30` | Maximum days since the last stopped turn ended<br>从最后停止轮次结束时起算的最长天数 |
| `notificationDurationSeconds` | integer | `3` | Notification auto-dismiss time, 1–60 seconds<br>通知自动消失时间，1–60 秒 |
| `waitForIdleSeconds` | number | `30` | Shared maximum wait for a chat to become idle<br>各类共用的会话空闲等待上限，单位秒 |
| `matchMode` / `caseSensitive` / `triggerPatterns` | string / boolean / string[] | `contains` / `false` / `[]` | Legacy context-matching fields, supports `regex`<br>上下文匹配兼容字段，支持 `regex` |
| `goalTest.question` / `goalTest.expectedAnswer` | string / string | Built-in question / `21`<br>内置题目 / `21` | Independent test, expected answer stays local<br>独立答题，预期答案只用于本机校验 |
| `goalTest.timeoutSeconds` | number | `300` | Answer and model-connectivity observation timeouts, in seconds<br>答题及模型连通观察的等待上限，单位秒 |
| `settingsUi.language` | string | `auto` | System language or `zh-CN`, `zh-TW`, `en-US`<br>跟随系统，或指定简体中文、繁體中文、英文 |
| `settingsUi.popupEntryEnabled` / `settingsUi.nativeSettingsEnabled` | boolean / boolean | `true` / `false` | Popup entry and expanded native fields<br>弹窗入口与展开原生详细字段 |
| `compactObservationSeconds` | number | `30` | Minimum observation after Compact starts, in seconds<br>压缩启动后的最短观察时间，单位秒 |
| `composerRetryAttempts` / `composerRetryIntervalSeconds` | number / number | `5` / `2` | Control-location attempts and retry interval in seconds<br>控件定位总次数及重试间隔，单位秒 |
| `exceptionPolicies.context.enabled` | boolean | `true` | Context-event handling<br>上下文事件处理 |
| `exceptionPolicies.network.enabled` / `exceptionPolicies.auth.enabled` / `exceptionPolicies.service.enabled` | boolean / boolean / boolean | `false` / `false` / `false` | Per-category handling switches<br>网络、鉴权、服务故障的独立开关 |
| `exceptionPolicies.network.retry` | object | `initialSeconds=30`, `maxSeconds=3600`, `maxAttempts=50` | Network exponential backoff<br>网络递增重试等待 |
| `exceptionPolicies.service.retry` | object | `intervalSeconds=300`, `maxAttempts=3` | Base retry interval and tests per round, maximum wait 900 seconds<br>基础间隔及每轮测试次数，单次等待最多 900 秒 |
| `goalInspection.enabled` | boolean | `true` | Running-Goal IQ inspection<br>运行中 Goal 智商巡检 |
| `goalInspection.intervalMode` / `goalInspection.scanMultiplier` | string / number | `scan_multiple` / `2` | Scan multiple or `independent` mode<br>按扫描间隔倍数巡检，或使用 `independent` 独立间隔 |
| `goalInspection.intervalSeconds` | number | `600` | Independent inspection interval in seconds<br>独立巡检间隔，单位秒 |

Each event category has its own text or regular-expression rules, entered as a JSON string array. Explicit context-category fields take priority over legacy top-level context fields. Search error codes or names in Triggers and Event handling to locate the relevant category. For Stop matching of a final reply containing HTTP 503, enable the service category and add `["HTTP 503"]` as a text-contains rule.

各类事件独立设置文本或正则规则，以 JSON 字符串数组填写。上下文类别的显式字段优先于旧版顶层兼容字段。在“触发机制”和“事件处理”搜索错误码或错误名可定位类别。若希望 Stop 匹配包含 HTTP 503 的最后一条助手回复，可启用服务故障类别，并添加 `["HTTP 503"]` 文本包含规则。

Within each scan, IQ inspection groups targets by model and test configuration, creates one test per group, and uses the lowest known reasoning level as the representative. Every target still receives its own source, Goal-identity, and pause/resume receipt checks. Recovery state records `compactAttemptCount`, with a maximum of 4 confirmed or uncertain Compact sends per case.

每次扫描中的智商巡检按模型和测试配置分组，每组创建一次测试，以最低已知推理档位作为代表。每个目标仍独立核对来源、Goal 身份及暂停、恢复回执。恢复状态中的 `compactAttemptCount` 记录每个案例已确认或结果不明的压缩发送次数，上限为 4 次。

The service base interval is capped at 900 seconds and other individual waits at 3600 seconds. Finite values above the limit are clamped when read and corrected on the next valid save. Negative, nonnumeric, and infinite values are rejected. Environment variables `COMPACT_TRIGGER_CONFIG` and `COMPACT_TRIGGER_DATA` override the configuration path and runtime-data directory. Personal settings stay local, and distribution packages use the default template.

服务故障基础间隔上限为 900 秒，其他单次等待上限为 3600 秒。有限超值读取时按上限生效，下次有效保存时修正。负数、非数及无穷值会被拒绝。环境变量 `COMPACT_TRIGGER_CONFIG` 和 `COMPACT_TRIGGER_DATA` 分别指定配置路径及运行数据目录。个人配置只留本机，分发包使用默认模板。
<!-- configuration:end -->

<!-- structure:start -->
## Project structure / 目录结构

The main source directories and entry points are listed below.

主要源码目录及入口如下。

```text
GTAM/
├── .codex-plugin/
├── bin/
├── lib/
├── locales/
├── hooks/
├── windows/
├── ui/
├── scripts/
│   └── 生成安装器.bat
├── packaging/
├── tests/
└── config.defaults.json
```

| Path / 路径 | Contents / 内容 |
| --- | --- |
| `.codex-plugin/` | Plugin manifest<br>插件清单 |
| `bin/`, `hooks/` | Agent, hooks, scan and settings entry points<br>Agent、Hook、扫描与设置入口 |
| `lib/` | Recovery, testing, configuration and records<br>恢复、测试、配置与记录逻辑 |
| `locales/`, `ui/` | Language catalogs, TypeScript settings UI and the MCP App test-results panel<br>语言包、TypeScript 设置界面及 MCP App 测试记录面板 |
| `windows/` | Windows native operations<br>Windows 原生操作 |
| `scripts/`, `packaging/` | Build, installation, upgrades and process management<br>构建、安装、升级及进程管理 |
| `tests/` | Regression tests and isolated acceptance<br>回归与隔离验收 |
| `config.defaults.json` | Distribution defaults<br>分发默认模板 |
<!-- structure:end -->

<!-- project-workflow:start -->
## Contributing / 贡献

When reporting an issue, describe reproduction steps, expected behavior, and actual behavior. Remove personal configuration, credentials, and business-chat content from logs. Feature changes should include regression coverage and preserve original-Goal checks and test-chat ownership checks.

提交问题时请描述复现步骤、预期行为和实际结果，并移除日志中的个人配置、凭据及业务聊天内容。功能修改应附回归，保留原 Goal 核验及测试聊天归属检查。

## License / 许可证

The plugin manifest is marked `UNLICENSED`. Third-party notices are provided separately.

插件清单标记为 `UNLICENSED`，第三方组件许可单独列出。

[Third-party notices](THIRD_PARTY_NOTICES.md)

[第三方组件许可](THIRD_PARTY_NOTICES.md)
<!-- project-workflow:end -->
