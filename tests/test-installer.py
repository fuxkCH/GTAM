"""Isolated acceptance of the actual Windows installer executable."""
import argparse
import base64
import json
import os
import shutil
from pathlib import Path
import subprocess
import tempfile
import time
import winreg

ROOT = Path(__file__).resolve().parent.parent
TEST_ROOT = Path(tempfile.gettempdir()) / "GTAM/tests/installer"


def powershell(script, env):
    encoded = base64.b64encode(script.encode("utf-16-le")).decode("ascii")
    command = ["powershell.exe", "-NoProfile", "-NonInteractive", "-EncodedCommand", encoded]
    result = subprocess.run(command, env=env, capture_output=True, timeout=120, creationflags=subprocess.CREATE_NO_WINDOW)
    if result.returncode:
        raise RuntimeError(result.stderr.decode("utf-8", errors="replace"))
    return result.stdout.decode("utf-8-sig")


def verify_window(installer, env):
    installer_version = json.loads((ROOT / '.codex-plugin/plugin.json').read_text(encoding='utf-8-sig'))['version']
    # Measure the shipped WinForms controls without showing a window or starting an install.
    powershell(r"""
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
[System.Windows.Forms.Application]::EnableVisualStyles()
$info = [Diagnostics.FileVersionInfo]::GetVersionInfo($env:GTAM_TEST_INSTALLER)
if ($info.FileVersion -ne ($env:GTAM_TEST_VERSION + '.0') -or $info.ProductVersion -ne $env:GTAM_TEST_VERSION) {
    throw ('Installer version mismatch: ' + $info.FileVersion + ' / ' + $info.ProductVersion)
}
$assembly = [Reflection.Assembly]::LoadFile($env:GTAM_TEST_INSTALLER)
$flags = [Reflection.BindingFlags]'NonPublic,Instance'
$options = $assembly.GetType('SetupOptions').GetConstructors($flags)[0].Invoke((,[string[]]@()))
$window = $assembly.GetType('SetupWindow').GetConstructors($flags)[0].Invoke((,$options))
try {
    $languages = $window.Controls | Where-Object { $_ -is [System.Windows.Forms.ComboBox] }
    if ($languages.Items.Count -ne 4) { throw 'Missing language choices' }
    $footer = $window.Controls | Where-Object { $_.Dock -eq 'Bottom' }
    if ($footer.Controls.Count -ne 2) { throw 'Missing installer buttons' }
    $status = $window.GetType().GetField('status',$flags).GetValue($window)
    $completion = $window.GetType().GetMethod('CompletionMessage',[Reflection.BindingFlags]'NonPublic,Static')
    $launch = $window.GetType().GetMethod('ShowLaunchGuidance',$flags)
    $sizes = @($window.Size, $window.MinimumSize, [Drawing.Size]::new(900, 600))
    foreach ($pair in @(@(3,'Install GTAM'),@(2,'安裝 GTAM'),@(1,'安装 GTAM'))) {
        $languages.SelectedIndex = $pair[0]
        if ($window.Controls.Text -notcontains $pair[1]) { throw 'Installer translation missing' }
        $before = $status.Text
        if ($before -notmatch '(退出|結束|quit) Codex' -or $before -notmatch 'Hooks') { throw ('Missing pre-install steps: ' + $before) }
        $launch.Invoke($window,$null)
        if ($status.Text -notmatch 'Hooks' -or $status.Text -notmatch '(信任|trust) GTAM' -or $status.Text -notmatch 'Codex') { throw 'Missing launch guidance' }
        $during = $status.Text
        foreach ($size in $sizes) {
            $window.Size = $size
            $window.PerformLayout()
            $footer.PerformLayout()
            if ($footer.Bottom -ne $window.ClientSize.Height) { throw 'Footer is not at window bottom' }
            foreach ($control in @($window.Controls) + @($footer.Controls)) {
                if (-not $control.Parent.ClientRectangle.Contains($control.Bounds)) {
                    throw ("Control outside parent: " + $control.Text + " " + $control.Bounds)
                }
            }
            $messages = @($before, $during)
            foreach ($native in @('connected','pending_restart','unavailable')) {
                $messages += $completion.Invoke($null,@('Install',$native,'review_required','pending_chat'))
            }
            foreach ($guidance in $messages) {
                $width = $status.Width - $status.Padding.Horizontal
                $measured = [Windows.Forms.TextRenderer]::MeasureText($guidance,$status.Font,[Drawing.Size]::new($width,0),[Windows.Forms.TextFormatFlags]::WordBreak)
                if ($measured.Height -gt $status.Height - $status.Padding.Vertical) { throw ('Installer guidance clipped: ' + $guidance) }
            }
        }
    }
} finally { $window.Dispose() }
""", dict(env, GTAM_TEST_INSTALLER=str(installer), GTAM_TEST_VERSION=installer_version))


def shortcut(env, target=None):
    return json.loads(powershell(r"""
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
$shell = New-Object -ComObject WScript.Shell
$path = Join-Path $env:GTAM_NATIVE_SHORTCUT_ROOT 'Work.lnk'
$link = $shell.CreateShortcut($path)
if ($env:TEST_LINK_TARGET) {
    $link.TargetPath = $env:TEST_LINK_TARGET
    $link.Arguments = ''
    $link.Save()
}
@{target=$link.TargetPath; arguments=$link.Arguments; icon=$link.IconLocation} | ConvertTo-Json -Compress
""", dict(env, TEST_LINK_TARGET=str(target or ''))))


def verify_agent_repair(work, env, installation, desktop, native):
    data = work / 'data'
    script = Path(installation['installedRoot']) / 'bin/gtam-agent.cjs'
    entry = Path(env['GTAM_NATIVE_ENTRY_ROOT'])
    agent_config = Path(env['COMPACT_TRIGGER_CONFIG'])
    original_config = agent_config.read_bytes()
    launcher = Path(installation['launcherDirectory']) / 'control-launcher.json'
    settings = launcher.read_bytes()
    receipt = entry / 'installation.json'
    original_receipt = receipt.read_bytes()
    launcher.unlink()
    Path(installation['shortcutPath']).unlink()
    shortcut(env, desktop)
    agent_config.write_text(json.dumps(dict(enabled=False, scanEnabled=False)))
    agent_env = dict(env)
    for key in ('CODEX_APP_TOOLS_PIPE_PATH', 'CODEX_APP_TOOLS_CALLER_HOST_ID', 'CODEX_THREAD_ID'):
        agent_env.pop(key, None)
    agent = subprocess.Popen([installation['environment']['nodePath'], str(script), '--data-root', str(data),
                              '--config-file', str(agent_config), '--entry-directory', str(entry)],
                             env=agent_env, stdin=subprocess.DEVNULL, creationflags=subprocess.CREATE_NO_WINDOW)
    try:
        for phase in ('startup', 'link recreation'):
            if phase == 'link recreation':
                shortcut(env, desktop)
            deadline = time.monotonic() + 20
            while time.monotonic() < deadline:
                if (launcher.is_file() and Path(installation['shortcutPath']).is_file()
                        and shortcut(env)['arguments'] == installation['shortcut']['arguments']):
                    break
                time.sleep(0.25)
            else:
                log = (data / 'standalone.log').read_text(encoding='utf-8') if (data / 'standalone.log').exists() else ''
                raise AssertionError('Agent repair failed at ' + phase + ' ' + log[-1500:])
            assert json.loads(launcher.read_bytes()) == json.loads(settings)
            assert not (launcher.parent / 'last-start.json').exists()
        # A stale receipt names the old Store directory. Only the isolated installation
        # and its links change, while Windows supplies the real registered package.
        store = native.parents[2]
        family = 'OpenAI.Codex_' + store.name.split('__')[-1]
        previous = store.with_name('OpenAI.Codex_0.0.0.0_x64__' + family.split('_')[-1]) / 'app'
        stale = json.loads(original_receipt)
        stale['environment'].update(packageFamilyName=family, desktopPath=str(previous / 'ChatGPT.exe'),
                                    nativePath=str(previous / 'resources/codex.exe'))
        receipt.write_text(json.dumps(stale), encoding='utf-8')
        shortcut(env, previous / 'ChatGPT.exe')
        deadline = time.monotonic() + 20
        while time.monotonic() < deadline:
            # The Agent replaces the launcher file atomically. Windows can deny reads during that swap.
            try:
                current = json.loads(launcher.read_bytes())
            except PermissionError:
                time.sleep(0.25)
                continue
            updated = shortcut(env)
            if (current['nativePath'] == str(native) and updated['arguments'] == installation['shortcut']['arguments']
                    and updated['icon'].startswith(str(native.parents[1] / 'ChatGPT.exe'))):
                break
            time.sleep(0.25)
        else:
            raise AssertionError('Agent did not rediscover the registered Codex package')
        assert current['nodePath'] == installation['environment']['nodePath']
        assert not (launcher.parent / 'last-start.json').exists()
        print('PASS: Agent startup repair, recreated links and real Store discovery after the previous directory disappeared.')
    finally:
        (data / 'standalone.stop').write_text(json.dumps(dict(agentPid=agent.pid)))
        try:
            agent.wait(timeout=15)
        finally:
            agent_config.write_bytes(original_config)
            receipt.write_bytes(original_receipt)
            launcher.write_bytes(settings)


def stop_desktop_fixture(work, env, desktop):
    (work / "stop-desktop").touch()
    powershell(r"""
Get-CimInstance Win32_Process -Filter "Name = 'ChatGPT.exe'" |
    Where-Object { $_.ExecutablePath -eq $env:TEST_DESKTOP } |
    ForEach-Object { Wait-Process -Id $_.ProcessId -Timeout 15 -ErrorAction SilentlyContinue }
""", dict(env, TEST_DESKTOP=str(desktop)))


def verify_codex_update(work, env, native, old_desktop, installation):
    # Replace only the Store inventory and the desktop window. Use the installed
    # entry, launcher, plugin cache, and a copy of the actual Codex CLI for RPC.
    new_store = work / "updated-store"
    app = new_store / "app"
    executable = app / "ChatGPT.exe"
    updated_cli = app / "resources/codex.exe"
    updated_cli.parent.mkdir(parents=True)
    shutil.copyfile(native, updated_cli)
    compiler = Path(os.environ["SystemRoot"]) / "Microsoft.NET/Framework64/v4.0.30319/csc.exe"
    subprocess.run([str(compiler), "/nologo", "/target:winexe", "/reference:System.Web.Extensions.dll",
                    "/out:" + str(executable), str(ROOT / "tests/fixtures/desktop-entry.cs")], check=True)
    writer = work / "data/writer.json"
    generation = json.loads(writer.read_text(encoding="utf-8-sig"))["generation"]
    old_desktop.unlink()
    shortcut(env, executable)
    try:
        status = powershell(r"""
$ErrorActionPreference = 'Stop'
function Get-AppxPackage {
    [pscustomobject]@{InstallLocation=$env:TEST_STORE;PackageFamilyName='GTAM_Test_Codex';Status='Ok'}
}
. (Join-Path $env:GTAM_NATIVE_ENTRY_ROOT 'native-control.ps1')
Start-GtamEntry | ConvertTo-Json -Depth 8 -Compress
""", dict(env, GTAM_ENTRY_TEST_ROOT=str(work), TEST_STORE=str(new_store)))
        connection = json.loads(status)
        assert connection["native"]["state"] == "connected", connection
        launch = Path(installation["launcherDirectory"])
        settings = json.loads((launch / "control-launcher.json").read_text(encoding="utf-8-sig"))
        assert settings["nativePath"] == str(updated_cli)
        assert settings["nodePath"] == installation["environment"]["nodePath"]
        receipt = json.loads((launch / "last-start.json").read_text(encoding="utf-8-sig"))
        assert receipt["nativeOwnerVerified"] and receipt["desktop"]["executable"] == str(executable)
        assert receipt["userDataPath"] == installation["environment"]["userDataPath"]
        assert json.loads(writer.read_text(encoding="utf-8-sig"))["generation"] == generation
        assert Path(installation["shortcutPath"]).is_file()
        updated = shortcut(env)
        assert updated['arguments'] == installation['shortcut']['arguments'], updated
        assert updated['icon'].startswith(str(executable)), updated
        print("PASS: Codex move, existing profile, unchanged plugin generation, bundled Node and live native RPC.")
    finally:
        stop_desktop_fixture(work, env, executable)
        shutil.copyfile(executable, old_desktop)


def verify(installer):
    TEST_ROOT.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="acceptance-", dir=TEST_ROOT) as temporary:
        work = Path(temporary)
        install_root = work / "installed"
        resources = work / "desktop/resources"
        desktop = work / "desktop/ChatGPT.exe"
        entry = work / "entry"
        profile = work / "profile"
        registry_name = "Software" + chr(92) + "GTAM" + chr(92) + "InstallerTests" + chr(92) + work.name.replace(chr(95), chr(45))
        env = dict(os.environ, CODEX_HOME=str(work / "home"), COMPACT_TRIGGER_DATA=str(work / "data"),
                   COMPACT_TRIGGER_CONFIG=str(work / "settings/config.json"), GTAM_NATIVE_ENTRY_ROOT=str(entry),
                   GTAM_NATIVE_SHORTCUT_ROOT=str(work / "menu"), GTAM_SETUP_REGISTRY_KEY="HKCU:" + chr(92) + registry_name,
                   GTAM_SKIP_STANDALONE="1", TEMP=str(work), TMP=str(work))
        verify_window(installer, env)
        native_script = "$ErrorActionPreference='Stop'; . '" + str(ROOT / "scripts/native-control.ps1") + "'; $p=@(Get-GtamDesktopPackages); if($p.Count -ne 1){throw 'Native Codex discovery is ambiguous'}; $p[0].nativePath"
        native = Path(powershell(native_script, env).strip())
        desktop.parent.mkdir(parents=True)
        desktop.touch()
        profile.mkdir()
        (profile / "Local State").write_text("{}")
        (work / "home").mkdir()
        junction = "New-Item -ItemType Junction -Path '" + str(resources) + "' -Target '" + str(native.parent) + "' | Out-Null"
        powershell(junction, env)

        def run(executable, *args, success=True, launch_env=env):
            result = subprocess.run([str(executable), "--silent", "--install-root", str(install_root), *args],
                                    env=launch_env, timeout=120, creationflags=subprocess.CREATE_NO_WINDOW)
            if (result.returncode == 0) != success:
                log = install_root / "setup.log"
                raise AssertionError(str(result.returncode) + "\n" + (log.read_text(encoding="utf-8-sig") if log.exists() else ""))

        def wait_for_cleanup():
            for attempt in range(250):
                if not owned.exists() and not (install_root / "setup-uninstalling").exists():
                    break
                time.sleep(0.1)
            if owned.exists() or (install_root / "setup-uninstalling").exists():
                cleanup_error = install_root / "setup.log.cleanup"
                detail = cleanup_error.read_text(encoding="utf-8", errors="replace") if cleanup_error.exists() else ""
                raise AssertionError("Uninstall cleanup incomplete: " + str([f.name for f in install_root.iterdir()]) + " " + detail)

        def read(name):
            return json.loads((install_root / name).read_text(encoding="utf-8-sig"))

        try:
            arguments = ("--no-launch", "--desktop-path", str(desktop), "--user-data-path", str(profile))
            (work / 'menu').mkdir()
            shortcut(env, desktop)
            run(installer, *arguments, "--language", "en-US")
            receipt = read("setup-installation.json")
            package = Path(receipt["packageRoot"])
            guide = (package / "安装说明.md").read_bytes()
            assert guide == (ROOT / "packaging/安装说明-分发版.md").read_bytes(), "Embedded installation guide is out of date"
            native_receipt = json.loads((entry / "installation.json").read_text(encoding="utf-8-sig"))
            assert native_receipt["environment"]["nodePath"] == str(package / "runtime/node.exe")
            with winreg.OpenKey(winreg.HKEY_CURRENT_USER, registry_name) as key:
                assert winreg.QueryValueEx(key, "DisplayVersion")[0] == receipt["version"]
                assert "--uninstall" in winreg.QueryValueEx(key, "UninstallString")[0]
            result = read("setup-result.json")
            assert result["connection"]["native"]["state"] == "unavailable"
            assert result["connection"]["agent"]["state"] == "stopped"
            settings = work / "settings/config.json"
            original_settings = settings.read_bytes()
            assert json.loads(original_settings)["settingsUi"]["language"] == "en-US"
            assert shortcut(env)['arguments'] == native_receipt['shortcut']['arguments']
            verify_agent_repair(work, env, native_receipt, desktop, native)
            verify_codex_update(work, env, native, desktop, native_receipt)
            assert settings.read_bytes() == original_settings
            run(installer, *arguments)
            assert settings.read_bytes() == original_settings
            owned = install_root / "GTAM-Setup.exe"
            assert owned.is_file()
            run(owned, "--check")
            corrupt = package / "runtime/LICENSE"
            original_license = corrupt.read_bytes()
            corrupt.write_text("damaged")
            run(installer, *arguments, success=False)
            corrupt.write_bytes(original_license)
            unowned = package / "keep-user-file.txt"
            unowned.write_text("keep")
            run(owned, "--uninstall")
            assert not (install_root / "setup-installation.json").exists()
            assert not (entry / "installation.json").exists()
            assert unowned.read_text() == "keep"
            restored = shortcut(env)
            assert restored['target'] == str(desktop) and not restored['arguments'], restored
            assert settings.read_bytes() == original_settings
            try:
                winreg.OpenKey(winreg.HKEY_CURRENT_USER, registry_name)
                raise AssertionError("Uninstall registration remains")
            except FileNotFoundError:
                pass
            wait_for_cleanup()
            # Exercise the actual EXE's normal auto-start branch while Desktop stays open.
            (work / "stop-desktop").unlink(missing_ok=True)
            resources.rmdir()
            resources.mkdir()
            shutil.copyfile(native, resources / "codex.exe")
            try:
                run(installer, *arguments[1:], "--language", "zh-TW",
                    launch_env=dict(env, GTAM_ENTRY_TEST_ROOT=str(work), GTAM_ENTRY_TEST_DELAY_MS="17000"))
                result = read("setup-result.json")
                assert result["connection"]["native"]["state"] == "connected", result
                assert "launchError" not in result
                log = (install_root / "setup.log").read_text(encoding="utf-8-sig")
                assert "信任 GTAM" in log and "設定 → Hooks" in log, "Missing Hook prompt during automatic launch"
                assert "desktop-stdout" not in log and "desktop-stderr" not in log
                (work / "restart-server").touch()
                deadline = time.monotonic() + 15
                while not (work / "server-stopped").exists():
                    if time.monotonic() >= deadline:
                        raise AssertionError("Desktop did not release its initial server")
                    time.sleep(0.1)
                run(owned, "--check")
                rechecked = read("setup-result.json")
                assert rechecked["connection"]["native"]["state"] == "connected", rechecked
                print("PASS: EXE returned with a live slow Desktop, clean logs and a verified replacement app-server.")
            finally:
                stop_desktop_fixture(work, env, desktop)
            assert settings.read_bytes() == original_settings
            assert unowned.read_text() == "keep"
            run(installer, *arguments)
            assert settings.read_bytes() == original_settings
            run(installer, "--uninstall")
            wait_for_cleanup()
            assert unowned.read_text() == "keep"
            print("PASS: installer layout, embedded guide, self-contained EXE, bundled Node, isolated install/reinstall, Windows registration, connection check, corruption rejection, owned uninstall and configuration preservation.")
        finally:
            if resources.is_junction():
                resources.rmdir()
            try:
                winreg.DeleteKey(winreg.HKEY_CURRENT_USER, registry_name)
            except FileNotFoundError:
                pass


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--installer", required=True, type=Path)
    args = parser.parse_args()
    verify(args.installer.resolve())
