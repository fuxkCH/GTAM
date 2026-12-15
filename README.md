# GTAM

**Goal-task automatic management**

automatic exception handling, auto-start/stop according to IQ test result for goal-mode task

goal 模式任务的异常接管、自动化智商测试与任务启停。

GTAM 为 Codex 桌面端提供异常扫描、上下文压缩、独立智商测试和 Goal 启停控制。测试使用目标会话相同的模型及推理档位；通过验证后才能恢复原 Goal。测试会话先记录结果，再按精确归属凭证清理。

<!-- quick-start:start -->
## 快速开始

适用于 64 位 Windows 与 Codex 桌面应用。

### 使用安装器

`GTAM-1.5.0-Setup.exe` 内置插件包和 Node.js 24.24.0。拿到安装器后可直接安装。

1. 保存工作，从应用菜单退出 Codex，双击安装器并点击“安装”。
2. 安装器自动启动 Codex 时，打开“设置 → Hooks”，审阅并信任 GTAM。返回安装窗口，等待本轮连接检查结束。
3. 从应用菜单退出 Codex，再点击安装器的“启动并检查”。随后打开并保持一个聊天，等待聊天交接和 AppTools 检查完成。已关闭安装器时，可用开始菜单的“Codex（GTAM）”启动。
4. 在安装器日志中核对五项状态。原生连接、聊天交接和 AppTools 均为 `connected`，Agent 为 `running`，Hook 信任为 `trusted`。若仍在等待，保持聊天打开，按安装器提示操作并点击“检查连接”。
5. 在 GTAM 插件设置入口选择“打开完整设置弹窗（长文本编辑）”，也可在聊天中请求打开 GTAM 设置，调用 `gtam_settings_open_popup`。修改后点击“保存更改”。

### 从源码生成安装器

构建环境需要 Git、Python 3.11 或更高版本，以及 Windows PowerShell 和系统 .NET Framework 4.x 的 64 位 C# 编译器。构建脚本使用系统目录中的 `Microsoft.NET/Framework64/v4.0.30319/csc.exe`。

~~~powershell
git clone --branch master https://github.com/fuxkCH/GTAM.git
cd GTAM
~~~

在资源管理器中双击 `scripts/生成安装器.bat`。首次构建会从 Node.js 官网下载并校验 Node.js 24.24.0。成品保存在 `dist/release/GTAM-1.5.0-windows-x64/`，重复构建时目录名会追加序号。BAT 窗口会显示实际安装器路径及 SHA-256。也可在仓库根目录执行以下命令。

~~~powershell
py -3 -X utf8 scripts/build-installer.py --release
~~~

### 配置服务故障后的 Goal 恢复

1. 在“触发机制”开启“监听 PostModelRequest”。
2. 在“事件处理”启用“服务故障 / 限流”，选择“递增间隔测试并恢复 Goal”。
3. 在“智商测试”核对题目、预期答案和答题等待上限，点击“保存更改”。独立答题会产生模型请求。

首次确认请求失败且原 Goal 为 `blocked` 后，等待 1 秒再答题。答题通过后复核目标会话、Goal 和失败轮次，再恢复原 Goal。若答题没有回复，或同一 Goal 恢复后在一个基础间隔内再次遇到服务故障，先等一个基础间隔再答题。此后每次连续失败都将等待时间翻倍，最长 15 分钟。分发默认基础间隔为 300 秒，后续依次等待 5、10、15、15 分钟；默认每轮最多答题 3 次，连续失败时跨轮次及重启保留计时。

结构化 HTTP 429、500～599 状态码均归入“服务故障 / 限流”，502 与 503 共用连续失败计数。1.5.0 对纯文字请求错误自动识别常见 503 格式；仅含 `HTTP 502` 或 `502 Bad Gateway` 的错误需要在该类别添加触发文本。

原生通道优先。原生明确未发送时，可在已解锁的桌面通过目标会话操作兜底。发送结果未知时等待核对。日志保存在对应项目根目录，升级和卸载保留个人配置与恢复记录。详见[安装说明](packaging/安装说明-分发版.md)。
<!-- quick-start:end -->

<!-- configuration:start -->
## 默认配置

分发默认值来自 `config.defaults.json`。首次使用时请核对“智商测试”的题目和答案，以及“智商巡检”开关。默认巡检开启，会定期测试运行中的 Goal，通过结果控制其暂停与恢复。

| 配置 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| enabled | boolean | true | 插件总开关 |
| scanEnabled / scanIntervalSeconds | boolean / number | true / 300 | 启动首扫及定时扫描，单位秒 |
| stopHookEnabled / postModelRequestHookEnabled | boolean / boolean | false / false | 事件监听按需启用 |
| triggerPatterns | string[] | [] | 各类触发文本的分发默认值均为空 |
| matchMode / caseSensitive | string / boolean | contains / false | 支持文本包含或正则匹配 |
| goalInspection.enabled | boolean | true | 定期测试运行中的 Goal，不通过则暂停，后续通过后恢复插件所暂停的任务 |
| goalInspection.scanMultiplier | number | 2 | 默认巡检周期为扫描间隔的两倍 |
| goalTest.question / goalTest.expectedAnswer | string / string | 内置题目 / 21 | 可在“智商测试”编辑，预期答案用于校验 |
| goalTest.timeoutSeconds | number | 300 | 独立答题等待上限，单位秒，预期答案不发送给测试模型 |
| exceptionPolicies.network.retry | object | initialSeconds=30, maxSeconds=3600, maxAttempts=50 | 初始间隔、最大单次间隔（秒）和最多次数，网络策略默认关闭 |
| composerRetryAttempts / composerRetryIntervalSeconds | number / number | 5 / 2 | 控件定位总次数及重试间隔（秒） |
| compactObservationSeconds | number | 30 | 压缩观察与独立测试并行，单位秒 |
| exceptionPolicies.service.enabled | boolean | false | 启用后可按递增间隔测试并恢复服务故障导致的中断 |
| exceptionPolicies.service.retry | object | intervalSeconds=300, maxAttempts=3 | 基础重试间隔（秒，上限 900 秒）与每轮最多尝试次数，连续无回复时跨轮次计时 |
| settingsUi.language | string | auto | 支持跟随系统、简体中文、繁體中文和 English |
| settingsUi.popupEntryEnabled / settingsUi.nativeSettingsEnabled | boolean / boolean | true / false | 默认提供弹窗设置入口，原生详细字段收起 |

其他单次等待超过 3600 秒自动重置为 3600 秒。环境变量 `COMPACT_TRIGGER_CONFIG`、`COMPACT_TRIGGER_DATA` 均为路径字符串，分别覆盖配置文件与运行数据目录。未设置时由安装与运行入口确定。个人配置保存在本机，分发包使用默认模板。
<!-- configuration:end -->

## 验证

~~~powershell
node scripts/build-settings-ui.cjs --check
node --require ./tests/fixtures/no-personal-config.cjs --test --test-concurrency=1 tests/*.test.cjs
~~~

浏览器验证按可用环境执行；Windows 原生验收需要交互桌面。

<!-- structure:start -->
## 目录结构

~~~text
.codex-plugin/  插件清单
bin/            进程与命令入口
hooks/          事件入口
lib/            恢复、测试、调度与配置
locales/        界面语言包
packaging/      安装器和安装说明
scripts/        构建与独立进程管理
tests/          通用回归与隔离夹具
ui/             TypeScript 设置界面
windows/        Windows 原生操作
vendor/         第三方依赖
config.defaults.json
~~~
<!-- structure:end -->

## 贡献与许可

提交问题和日志前请移除个人配置、凭据及业务会话内容。修改应附回归，并保持原 Goal 保护与测试会话归属校验。第三方许可见 THIRD_PARTY_NOTICES.md；插件许可标记以清单为准。
