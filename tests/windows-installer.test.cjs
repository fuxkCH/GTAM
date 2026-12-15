const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const {spawnSync} = require('node:child_process');

const backend = path.resolve(__dirname, '../packaging/installer/Setup.ps1');
const setupSource = path.resolve(__dirname, '../packaging/installer/Setup.cs');

test('installer guides the first restart and reports the actual result after launch', () => {
  const script = `
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
$source = Get-Content -LiteralPath ${literal(setupSource)} -Raw -Encoding UTF8
$references = 'System.Windows.Forms', 'System.Drawing', 'System.Web.Extensions', 'System.IO.Compression', 'System.IO.Compression.FileSystem'
$types = Add-Type -TypeDefinition $source -ReferencedAssemblies $references -PassThru -WarningAction SilentlyContinue
$window = $types | Where-Object Name -eq 'SetupWindow'
$words = $types | Where-Object Name -eq 'SetupText'
$set = $words.GetMethod('Load', [Reflection.BindingFlags]'NonPublic,Static')
[void]$set.Invoke($null,@([IO.File]::ReadAllText(${literal(path.resolve(__dirname,'../locales/zh-CN.json'))})))
$message = $window.GetMethod('CompletionMessage', [Reflection.BindingFlags]'NonPublic,Static')
$wait = $window.GetMethod('WaitingMessage', [Reflection.BindingFlags]'NonPublic,Static')
function Get-WaitingMessage($handoff, $reason, $tools='pending_chat', $native='connected', $agent='running', $hooks='unknown', $nativeReason='') {
  $json = @{connection=@{native=@{state=$native;reason=$nativeReason};agent=@{state=$agent};handoff=@{state=$handoff;reason=$reason};appTools=@{state=$tools};hooks=@{state=$hooks}}} | ConvertTo-Json -Depth 4
  $result = (New-Object Web.Script.Serialization.JavaScriptSerializer).DeserializeObject($json)
  $wait.Invoke($null, (, $result))
}
@{
  timeout = Get-WaitingMessage 'pending_chat' '' 'pending_chat' 'unavailable' 'unverified' 'unknown' 'desktop_process_timeout'
  first = Get-WaitingMessage 'pending_chat' ''
  stale = Get-WaitingMessage 'unverified' 'control_owner_unavailable' 'unverified'
  tools = Get-WaitingMessage 'connected' '' 'pending_chat'
  success = Get-WaitingMessage 'connected' '' 'connected'
  mismatch = Get-WaitingMessage 'unverified' 'control_handoff_owner_mismatch'
  ambiguous = Get-WaitingMessage 'unverified' 'control_owner_not_unique'
  restart = Get-WaitingMessage 'pending_chat' '' 'pending_chat' 'pending_restart'
  stopped = Get-WaitingMessage 'pending_chat' '' 'pending_chat' 'connected' 'stopped'
  needsReview = Get-WaitingMessage 'connected' '' 'pending_chat' 'connected' 'running' 'review_required'
  connected = $message.Invoke($null, @('Install', 'connected', 'unknown', 'pending_chat'))
  pendingRestart = $message.Invoke($null, @('Install', 'pending_restart', 'unknown', 'pending_chat'))
  pendingCheck = $message.Invoke($null, @('Install', 'unavailable', 'unknown', 'pending_chat'))
  restarted = $message.Invoke($null, @('Launch', 'connected', 'unknown', 'pending_chat'))
  ready = $message.Invoke($null, @('Check', 'connected', 'trusted', 'connected'))
  english = $(
    [void]$set.Invoke($null,@([IO.File]::ReadAllText(${literal(path.resolve(__dirname,'../locales/en-US.json'))})))
    $message.Invoke($null, @('Install', 'pending_restart', 'unknown', 'pending_chat'))
    [void]$set.Invoke($null,@([IO.File]::ReadAllText(${literal(path.resolve(__dirname,'../locales/zh-CN.json'))})))
  )
  review = $message.Invoke($null, @('Launch', 'connected', 'review_required', 'connected'))
} | ConvertTo-Json -Compress
`;
  const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    encoding: 'utf8', windowsHide: true
  });
  assert.equal(result.status, 0, result.stderr);
  const messages = JSON.parse(result.stdout.replace(/^\uFEFF/u, ''));
  for (const message of [messages.connected, messages.pendingRestart, messages.pendingCheck]) {
    assert.match(message, /Hooks 设置中审阅并信任 GTAM/u);
    assert.match(message, /重启 Codex/u);
    assert.match(message, /启动并检查/u);
    assert.match(message, /打开聊天完成 MCP 交接/u);
  }
  for (const message of [messages.first, messages.stale, messages.tools]) {
    assert.match(message, /原生.*已接通.*自动复查/u);
    assert.doesNotMatch(message, /重启|退出/u);
  }
  assert.match(messages.timeout, /超时.*自动复查/u);
  assert.doesNotMatch(messages.timeout, /已接通|重启/u);
  assert.match(messages.first, /打开聊天/u);
  assert.match(messages.stale, /交接/u);
  assert.match(messages.tools, /AppTools/u);
  for (const key of ['success','mismatch','ambiguous','restart','stopped','needsReview']) assert.ok(!messages[key], key);
  assert.match(messages.restarted, /打开聊天完成 MCP 交接/u);
  assert.match(messages.ready, /已完成 MCP 交接/u);
  assert.doesNotMatch(messages.restarted + messages.ready, /重启|退出/u);
  assert.match(messages.english,/Hooks/);
  assert.match(messages.english,/restart Codex/);
  assert.match(messages.review, /信任 GTAM/u);
  assert.doesNotMatch(messages.review, /重启|退出/u);
});

const literal = value => "'" + value.replaceAll("'", "''") + "'";
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gtam-setup-'));
  const packageRoot = path.join(root, 'application', 'packages', 'candidate');
  const installRoot = path.join(root, 'application');
  const registry = 'HKCU:\\Software\\GTAM\\InstallerTests\\' + path.basename(root);
  fs.mkdirSync(path.join(packageRoot, 'plugin', 'scripts'), {recursive: true});
  fs.mkdirSync(path.join(packageRoot, 'runtime'));
  fs.copyFileSync(process.execPath, path.join(packageRoot, 'runtime', 'node.exe'));
  fs.writeFileSync(path.join(installRoot, 'GTAM-Setup.exe'), 'owned setup');
  fs.writeFileSync(path.join(packageRoot, 'Uninstall-GTAM.ps1'), 'bootstrap');
  const receipt = {
    format: 1, pluginId: 'GTAM@gtam-local', packageRoot,
    state: 'pending_restart', environment: {nodePath: path.join(packageRoot, 'runtime', 'node.exe')}
  };
  fs.writeFileSync(path.join(packageRoot, 'plugin', 'scripts', 'native-control.ps1'), `
function Read-GtamInstallation { return (${literal(JSON.stringify(receipt))} | ConvertFrom-Json) }
function Start-GtamEntry { param([switch]$CheckOnly, [scriptblock]$BeforeLaunch)
  if (-not $CheckOnly) {
    if ($BeforeLaunch) { & $BeforeLaunch }
    [Console]::WriteLine('fixture-desktop-started')
  }
  return @{ native=@{state='pending_restart'}; agent=@{state='running'}; handoff=@{state='pending_chat'}; hooks=@{state='unknown'}; appTools=@{state='pending_chat'} }
}
`);
  fs.writeFileSync(path.join(packageRoot, 'Install.ps1'), `param([switch]$NoLaunch,[string]$NodePath,[string]$DesktopPath,[string]$UserDataPath)
if (Test-Path -LiteralPath (Join-Path $PSScriptRoot 'fail-install')) { throw 'fixture_install_failed' }
@{noLaunch=$NoLaunch.IsPresent;nodePath=$NodePath;desktopPath=$DesktopPath;profile=$UserDataPath}|ConvertTo-Json|Set-Content -LiteralPath (Join-Path $PSScriptRoot 'arguments.json') -Encoding UTF8
`);
  fs.writeFileSync(path.join(packageRoot, 'Uninstall.ps1'), `if (Test-Path -LiteralPath (Join-Path $PSScriptRoot 'fail-uninstall')) { throw 'fixture_uninstall_failed' }
[IO.File]::WriteAllText((Join-Path $PSScriptRoot 'uninstalled'), 'yes')
`);
  function run(action, extra = [], autoLaunch = false) {
    return spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', backend,
      '-Action', action, '-InstallRoot', installRoot, '-PackageRoot', packageRoot,
      '-Version', '1.3.0', '-PayloadHash', 'a'.repeat(64), ...(autoLaunch ? [] : ['-NoLaunch']), ...extra], {
      encoding: 'utf8', windowsHide: true,
      env: {...process.env, GTAM_SETUP_REGISTRY_KEY: registry}
    });
  }
  const read = name => JSON.parse(fs.readFileSync(path.join(installRoot, name), 'utf8').replace(/^\uFEFF/u, ''));
  t.after(() => {
    spawnSync('powershell.exe', ['-NoProfile', '-Command', `Remove-Item -LiteralPath ${literal(registry)} -Recurse -Force -ErrorAction SilentlyContinue`], {windowsHide: true});
    fs.rmSync(root, {recursive: true, force: true});
  });
  return {root, packageRoot, installRoot, registry, run, read};
}

test('installation announces Hook trust before the first automatic Desktop launch only', t => {
  const f = fixture(t);
  const install = f.run('Install', [], true);
  assert.equal(install.status, 0, install.stderr);
  assert.match(install.stdout, /setup\.autoLaunch\s+fixture-desktop-started/u);
  assert.equal(f.read('setup-result.json').connection.native.state, 'pending_restart');
  for (const action of ['Check', 'Launch']) {
    const next = f.run(action, [], true);
    assert.equal(next.status, 0, next.stderr);
    assert.doesNotMatch(next.stdout, /setup\.autoLaunch/u);
  }
});

test('GUI backend installs using the bundled runtime and reports the pending native connection', t => {
  const f = fixture(t);
  const result = f.run('Install', ['-DesktopPath', 'C:\\Codex\\ChatGPT.exe', '-UserDataPath', "C:\\Users\\O'Brien\\Codex"]);
  assert.equal(result.status, 0, result.stderr + result.stdout);
  assert.doesNotMatch(result.stdout, /setup\.autoLaunch|fixture-desktop-started/u);
  const args = JSON.parse(fs.readFileSync(path.join(f.packageRoot, 'arguments.json'), 'utf8').replace(/^\uFEFF/u, ''));
  assert.equal(args.nodePath, path.join(f.packageRoot, 'runtime', 'node.exe'));
  assert.equal(args.noLaunch, true);
  assert.equal(args.profile, "C:\\Users\\O'Brien\\Codex");
  const receipt = f.read('setup-installation.json');
  assert.equal(receipt.packageRoot, f.packageRoot);
  assert.equal(receipt.registryKey, f.registry);
  const status = f.read('setup-result.json');
  assert.equal(status.installed, true);
  assert.equal(status.connection.native.state, 'pending_restart');
  assert.equal(status.connection.handoff.state, 'pending_chat');
  const registered = spawnSync('powershell.exe', ['-NoProfile', '-Command', `(Get-ItemProperty -LiteralPath ${literal(f.registry)}).DisplayVersion`], {encoding: 'utf8', windowsHide: true});
  assert.equal(registered.status, 0, registered.stderr);
  assert.equal(registered.stdout.trim(), '1.3.0');
});

test('a failed update preserves the last successful installation receipt and permits retry', t => {
  const f = fixture(t);
  assert.equal(f.run('Install').status, 0);
  const before = fs.readFileSync(path.join(f.installRoot, 'setup-installation.json'));
  fs.writeFileSync(path.join(f.packageRoot, 'fail-install'), 'fail');
  const failure = f.run('Install');
  assert.notEqual(failure.status, 0);
  assert.match(failure.stderr, /fixture_install_failed/u);
  assert.deepEqual(fs.readFileSync(path.join(f.installRoot, 'setup-installation.json')), before);
  fs.unlinkSync(path.join(f.packageRoot, 'fail-install'));
  assert.equal(f.run('Install').status, 0);
});

test('uninstall registration is removed only after the plugin uninstall succeeds', t => {
  const f = fixture(t);
  assert.equal(f.run('Install').status, 0);
  fs.writeFileSync(path.join(f.packageRoot, 'fail-uninstall'), 'fail');
  assert.notEqual(f.run('Uninstall').status, 0);
  assert.ok(fs.existsSync(path.join(f.installRoot, 'setup-installation.json')));
  fs.unlinkSync(path.join(f.packageRoot, 'fail-uninstall'));
  const removed = f.run('Uninstall');
  assert.equal(removed.status, 0, removed.stderr + removed.stdout);
  assert.equal(fs.existsSync(path.join(f.installRoot, 'setup-installation.json')), false);
  const check = spawnSync('powershell.exe', ['-NoProfile', '-Command', `Test-Path -LiteralPath ${literal(f.registry)}`], {encoding: 'utf8', windowsHide: true});
  assert.equal(check.stdout.trim(), 'False');
});

test('a backend package outside the owned installation directory is rejected before running it', t => {
  const f = fixture(t);
  const outside = path.join(f.root, 'unowned');
  fs.mkdirSync(outside);
  const result = f.run('Install', ['-PackageRoot', outside]);
  assert.notEqual(result.status, 0);
  assert.equal(fs.existsSync(path.join(f.installRoot, 'setup-installation.json')), false);
});
