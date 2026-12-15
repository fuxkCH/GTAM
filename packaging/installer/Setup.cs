using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.IO.Compression;
using System.Linq;
using System.Reflection;
using System.Security.Cryptography;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using System.Windows.Forms;

internal static class SetupText
{
    internal static readonly string[] Languages = { "auto", "zh-CN", "zh-TW", "en-US" };
    private static Dictionary<string, string> strings = new Dictionary<string, string>();
    internal static void Load(string json)
    {
        strings = new JavaScriptSerializer().Deserialize<Dictionary<string, string>>(json);
    }
    internal static string Get(string key) { return strings[key]; }
    internal static void Select(string language)
    {
        if (language == "auto")
        {
            var culture = System.Globalization.CultureInfo.CurrentUICulture;
            language = "en-US";
            if (culture.TwoLetterISOLanguageName == "zh")
                language = culture.Parent.Name == "zh-Hant" || culture.Name == "zh-Hant" ? "zh-TW" : "zh-CN";
        }
        using (var resource = Assembly.GetExecutingAssembly().GetManifestResourceStream("GTAM." + language))
        using (var reader = new StreamReader(resource, Encoding.UTF8)) Load(reader.ReadToEnd());
    }
}

internal sealed class SetupOptions
{
    internal string Root = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Programs", "GTAM");
    internal string Language = "auto";
    internal string Desktop = "";
    internal string Profile = "";
    internal bool Silent, Uninstall, Check, NoLaunch, Verify;
    internal SetupOptions(string[] args)
    {
        SetupText.Select(Language);
        for (int index = 0; index < args.Length; index++)
        {
            switch (args[index])
            {
                case "--language":
                    Language = args[++index];
                    if (!SetupText.Languages.Contains(Language)) throw new ArgumentException("invalid_language");
                    SetupText.Select(Language);
                    break;
                case "--silent": Silent = true; break;
                case "--uninstall": Uninstall = true; break;
                case "--check": Check = true; break;
                case "--no-launch": NoLaunch = true; break;
                case "--verify-payload": Verify = true; break;
                case "--install-root": Root = args[++index]; break;
                case "--desktop-path": Desktop = args[++index]; break;
                case "--user-data-path": Profile = args[++index]; break;
                default: throw new ArgumentException(SetupText.Get("setup.arg") + " " + args[index]);
            }
        }
        Root = Path.GetFullPath(Root).TrimEnd(Path.DirectorySeparatorChar);
        if (Root.Length <= Path.GetPathRoot(Root).Length) throw new ArgumentException(SetupText.Get("setup.root"));
    }
}

internal sealed class Installer
{
    private readonly SetupOptions options;
    private readonly Action<string> output;
    private readonly Action beforeLaunch;
    private readonly Dictionary<string, object> metadata;
    private readonly JavaScriptSerializer json = new JavaScriptSerializer();
    internal string Version { get { return (string)metadata["version"]; } }
    private string PayloadHash { get { return (string)metadata["sha256"]; } }
    private string Receipt { get { return Path.Combine(options.Root, "setup-installation.json"); } }
    internal Installer(SetupOptions settings, Action<string> log, Action onBeforeLaunch = null)
    {
        options = settings;
        output = log;
        beforeLaunch = onBeforeLaunch;
        using (Stream stream = Assembly.GetExecutingAssembly().GetManifestResourceStream("GTAM.Metadata"))
        using (var reader = new StreamReader(stream)) metadata = json.Deserialize<Dictionary<string, object>>(reader.ReadToEnd());
    }
    internal static string Hash(Stream stream)
    {
        using (var algorithm = SHA256.Create()) return BitConverter.ToString(algorithm.ComputeHash(stream)).Replace("-", "").ToLowerInvariant();
    }
    private static string HashFile(string file)
    {
        using (var stream = File.OpenRead(file)) return Hash(stream);
    }
    private static void AssertPlainPath(string directory)
    {
        for (var item = new DirectoryInfo(directory); item != null; item = item.Parent)
            if (item.Exists && (item.Attributes & FileAttributes.ReparsePoint) != 0) throw new IOException(SetupText.Get("setup.link"));
    }
    private static string MemberPath(string root, string member)
    {
        string prefix = Path.GetFullPath(root).TrimEnd('\\') + "\\";
        if (member.Contains(":") || member.Contains("\\") || member.StartsWith("/")) throw new IOException(SetupText.Get("setup.member"));
        string result = Path.GetFullPath(Path.Combine(root, member.Replace('/', '\\')));
        if (!result.StartsWith(prefix, StringComparison.OrdinalIgnoreCase)) throw new IOException(SetupText.Get("setup.outside"));
        AssertPlainPath(Path.GetDirectoryName(result));
        if (File.Exists(result) && (File.GetAttributes(result) & FileAttributes.ReparsePoint) != 0) throw new IOException(SetupText.Get("setup.fileLink"));
        return result;
    }
    private static void ValidateFiles(string root)
    {
        foreach (string line in File.ReadAllLines(Path.Combine(root, "SHA256SUMS.txt")))
        {
            if (line.Length < 67 || line.Substring(64, 2) != "  ") throw new IOException(SetupText.Get("setup.manifest"));
            string member = MemberPath(root, line.Substring(66));
            if (HashFile(member) != line.Substring(0, 64)) throw new IOException(SetupText.Get("setup.hash") + " " + line.Substring(66));
        }
    }
    private string ExtractPackage()
    {
        AssertPlainPath(options.Root);
        Directory.CreateDirectory(options.Root);
        string packages = Path.Combine(options.Root, "packages");
        AssertPlainPath(packages);
        Directory.CreateDirectory(packages);
        string packageName = Path.Combine(packages, Version + "-" + PayloadHash.Substring(0, 16));
        string target = packageName;
        // Uninstall keeps user files in place. Never reuse their directory or skip a damaged installation.
        for (int suffix = 1; Directory.Exists(target) && !File.Exists(Path.Combine(target, "SHA256SUMS.txt")); suffix++)
        {
            AssertPlainPath(target);
            if (File.Exists(Receipt))
            {
                var managed = (System.Collections.IEnumerable)ReadJson(Receipt)["packages"];
                if (managed.Cast<string>().Contains(target, StringComparer.OrdinalIgnoreCase)) throw new IOException(SetupText.Get("setup.changed"));
            }
            target = packageName + "-" + suffix;
        }
        output(SetupText.Get("setup.verify"));
        using (Stream payload = Assembly.GetExecutingAssembly().GetManifestResourceStream("GTAM.Payload"))
        {
            if (Hash(payload) != PayloadHash) throw new IOException(SetupText.Get("setup.payload"));
            payload.Position = 0;
            using (var archive = new ZipArchive(payload, ZipArchiveMode.Read))
            {
                if (Directory.Exists(target))
                {
                    AssertPlainPath(target);
                    using (Stream expected = archive.GetEntry("SHA256SUMS.txt").Open())
                        if (Hash(expected) != HashFile(Path.Combine(target, "SHA256SUMS.txt"))) throw new IOException(SetupText.Get("setup.changed"));
                    ValidateFiles(target);
                    return target;
                }
                string staging = target + ".partial-" + Guid.NewGuid().ToString("N");
                Directory.CreateDirectory(staging);
                try
                {
                    foreach (ZipArchiveEntry entry in archive.Entries)
                    {
                        string file = MemberPath(staging, entry.FullName);
                        Directory.CreateDirectory(Path.GetDirectoryName(file));
                        using (Stream input = entry.Open())
                        using (Stream destination = new FileStream(file, FileMode.CreateNew)) input.CopyTo(destination);
                    }
                    ValidateFiles(staging);
                    Directory.Move(staging, target);
                }
                finally
                {
                    if (Directory.Exists(staging))
                    {
                        AssertPlainPath(staging);
                        Directory.Delete(staging, true);
                    }
                }
            }
        }
        return target;
    }
    private static string Quote(string value)
    {
        return "\"" + value.Replace("\"", "\\\"") + "\"";
    }
    private Dictionary<string, object> ReadJson(string file)
    {
        return json.Deserialize<Dictionary<string, object>>(File.ReadAllText(file));
    }
    private string SavedPackage()
    {
        var saved = ReadJson(Receipt);
        if (!String.Equals((string)saved["installRoot"], options.Root, StringComparison.OrdinalIgnoreCase)) throw new IOException(SetupText.Get("setup.mismatch"));
        string package = Path.GetFullPath((string)saved["packageRoot"]);
        string parent = Path.Combine(options.Root, "packages");
        if (!String.Equals(Path.GetDirectoryName(package), parent, StringComparison.OrdinalIgnoreCase)) throw new IOException(SetupText.Get("setup.package"));
        AssertPlainPath(package);
        ValidateFiles(package);
        return package;
    }
    private void RunBackend(string action, string package)
    {
        string script = Path.Combine(package, "Setup.ps1");
        string shell = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.System), "WindowsPowerShell", "v1.0", "powershell.exe");
        var arguments = new StringBuilder("-NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File ").Append(Quote(script));
        arguments.Append(" -Action ").Append(action).Append(" -InstallRoot ").Append(Quote(options.Root));
        arguments.Append(" -PackageRoot ").Append(Quote(package)).Append(" -Version ").Append(Quote(Version)).Append(" -PayloadHash ").Append(PayloadHash);
        if (action == "Uninstall") arguments.Append(" -SetupPid ").Append(Process.GetCurrentProcess().Id);
        if (action == "Install") arguments.Append(" -Language ").Append(options.Language);
        if (options.NoLaunch) arguments.Append(" -NoLaunch");
        if (options.Desktop.Length > 0) arguments.Append(" -DesktopPath ").Append(Quote(options.Desktop));
        if (options.Profile.Length > 0) arguments.Append(" -UserDataPath ").Append(Quote(options.Profile));
        var start = new ProcessStartInfo(shell, arguments.ToString()) {
            UseShellExecute = false, CreateNoWindow = true, RedirectStandardOutput = true, RedirectStandardError = true,
            StandardOutputEncoding = Encoding.UTF8, StandardErrorEncoding = Encoding.UTF8
        };
        // Child installer processes receive only machine configuration, never the calling chat's control context.
        foreach (string name in new[] { "CODEX_THREAD_ID", "CODEX_APP_TOOLS_PIPE_PATH", "CODEX_APP_TOOLS_CALLER_HOST_ID", "CODEX_MCP_PARENT_PID", "CODEX_MCP_PARENT_BINDING", "CODEX_DESKTOP_MCP_BINDINGS" }) start.EnvironmentVariables.Remove(name);
        using (var process = new Process { StartInfo = start })
        {
            var errors = new StringBuilder();
            object gate = new object();
            // The verified backend waits for the running uninstaller to release its image.
            var cleanupReady = new TaskCompletionSource<bool>();
            process.OutputDataReceived += delegate(object sender, DataReceivedEventArgs e) {
                if (e.Data == null) cleanupReady.TrySetResult(false);
                else if (action == "Uninstall" && e.Data == "setup.cleanup") cleanupReady.TrySetResult(true);
                else if (action == "Install" && e.Data == "setup.autoLaunch")
                {
                    if (beforeLaunch != null) beforeLaunch();
                    output(SetupText.Get("setup.autoLaunch"));
                }
                else if (e.Data == "setup.detect" || e.Data == "setup.checking") output(SetupText.Get(e.Data));
                else output(e.Data);
            };
            process.ErrorDataReceived += delegate(object sender, DataReceivedEventArgs e) {
                if (e.Data == null) return;
                lock (gate) errors.AppendLine(e.Data);
                output(e.Data);
            };
            process.Start();
            process.BeginOutputReadLine();
            process.BeginErrorReadLine();
            if (action == "Uninstall" && cleanupReady.Task.Result) return;
            process.WaitForExit();
            if (process.ExitCode != 0) throw new IOException(Explain(errors.ToString()));
        }
    }
    private static string Explain(string message)
    {
        if (message.Contains("native_desktop_unavailable")) return SetupText.Get("setup.unavailable");
        if (message.Contains("native_desktop_ambiguous")) return SetupText.Get("setup.ambiguous");
        if (message.Contains("native_profile_ambiguous") || message.Contains("native_profile_unverified")) return SetupText.Get("setup.selectProfile");
        return message.Length == 0 ? SetupText.Get("setup.error") : message;
    }
    internal Dictionary<string, object> Run(string action)
    {
        string lockName;
        using (var text = new MemoryStream(Encoding.UTF8.GetBytes(options.Root.ToLowerInvariant()))) lockName = "Local\\GTAM-Setup-" + Hash(text).Substring(0, 24);
        using (var gate = new Mutex(false, lockName))
        {
            bool acquired;
            try { acquired = gate.WaitOne(0); } catch (AbandonedMutexException) { acquired = true; }
            if (!acquired) throw new IOException(SetupText.Get("setup.busy"));
            try
            {
                AssertPlainPath(options.Root);
                if (action != "Uninstall" && File.Exists(Path.Combine(options.Root, "setup-uninstalling"))) throw new IOException(SetupText.Get("setup.wait"));
                if (action == "Verify")
                {
                    ExtractPackage();
                    return new Dictionary<string, object> { { "verified", true }, { "version", Version } };
                }
                string package = action == "Install" ? ExtractPackage() : SavedPackage();
                if (action == "Install")
                {
                    string current = Assembly.GetExecutingAssembly().Location;
                    string installed = Path.Combine(options.Root, "GTAM-Setup.exe");
                    if (!String.Equals(current, installed, StringComparison.OrdinalIgnoreCase))
                    {
                        string temporary = installed + ".new";
                        File.Copy(current, temporary, true);
                        if (File.Exists(installed)) File.Delete(installed);
                        File.Move(temporary, installed);
                    }
                }
                Dictionary<string, object> saved = action == "Uninstall" ? ReadJson(Receipt) : null;
                RunBackend(action, package);
                var result = ReadJson(Path.Combine(options.Root, "setup-result.json"));
                if (action == "Uninstall") Cleanup(saved);
                return result;
            }
            finally { gate.ReleaseMutex(); }
        }
    }
    private void Cleanup(Dictionary<string, object> receipt)
    {
        var packages = (System.Collections.IEnumerable)receipt["packages"];
        foreach (string package in packages.Cast<string>())
        {
            string parent = Path.Combine(options.Root, "packages");
            if (!String.Equals(Path.GetDirectoryName(package), parent, StringComparison.OrdinalIgnoreCase)) continue;
            if (!Directory.Exists(package)) continue;
            AssertPlainPath(package);
            string manifest = Path.Combine(package, "SHA256SUMS.txt");
            var directories = new HashSet<string>(StringComparer.OrdinalIgnoreCase) { package };
            foreach (string line in File.ReadAllLines(manifest))
            {
                string file = MemberPath(package, line.Substring(66));
                if (File.Exists(file) && HashFile(file) == line.Substring(0, 64)) File.Delete(file);
                for (string directory = Path.GetDirectoryName(file); directory.StartsWith(package, StringComparison.OrdinalIgnoreCase); directory = Path.GetDirectoryName(directory)) directories.Add(directory);
            }
            File.Delete(manifest);
            foreach (string directory in directories.OrderByDescending(item => item.Length))
                if (Directory.Exists(directory) && !Directory.EnumerateFileSystemEntries(directory).Any()) Directory.Delete(directory);
        }
        File.Delete(Path.Combine(options.Root, "setup-result.json"));
        string packagesRoot = Path.Combine(options.Root, "packages");
        if (!Directory.EnumerateFileSystemEntries(packagesRoot).Any()) Directory.Delete(packagesRoot);
        output(SetupText.Get("setup.removed"));
    }
    internal static string State(Dictionary<string, object> result, string area, string field = "state")
    {
        object connection, section, state;
        if (result.TryGetValue("connection", out connection) && ((Dictionary<string, object>)connection).TryGetValue(area, out section) && ((Dictionary<string, object>)section).TryGetValue(field, out state)) return state.ToString();
        return "unknown";
    }
}

internal sealed class SetupWindow : Form
{
    private readonly SetupOptions options;
    private readonly Installer installer;
    private readonly Label status = new Label();
    private readonly TextBox log = new TextBox();
    private readonly Button primary = new Button();
    private readonly Button close = new Button();
    private readonly ProgressBar progress = new ProgressBar();
    private readonly ComboBox language = new ComboBox();
    private bool busy, installed, checkOnly;
    // Allow a cold Desktop startup plus opening a chat and its MCP (about 165 s on a slow start).
    private static readonly TimeSpan HandoffWindow = TimeSpan.FromMinutes(3);
    private const int RecheckDelayMs = 5000; // One RPC timeout between completed probes.
    internal SetupWindow(SetupOptions settings)
    {
        options = settings;
        installer = new Installer(options, Append, ShowLaunchGuidance);
        Font = new Font("Microsoft YaHei UI", 9F);
        ClientSize = new Size(600, 410);
        MinimumSize = new Size(570, 430);
        StartPosition = FormStartPosition.CenterScreen;
        var heading = new Label { Font = new Font(Font.FontFamily, 18F, FontStyle.Bold), Location = new Point(24, 20), AutoSize = true };
        var description = new Label { Location = new Point(26, 64), Size = new Size(548, 34) };
        status.SetBounds(26, 98, 548, 72);
        status.BackColor = Color.FromArgb(232, 242, 255);
        status.ForeColor = Color.FromArgb(18, 59, 107);
        status.Padding = new Padding(10, 0, 10, 0);
        status.TextAlign = ContentAlignment.MiddleLeft;
        progress.SetBounds(26, 176, 548, 6);
        description.Anchor = status.Anchor = progress.Anchor = AnchorStyles.Top | AnchorStyles.Left | AnchorStyles.Right;
        log.Multiline = true;
        log.ReadOnly = true;
        log.ScrollBars = ScrollBars.Vertical;
        log.SetBounds(26, 195, 548, 106);
        log.Anchor = AnchorStyles.Top | AnchorStyles.Bottom | AnchorStyles.Left | AnchorStyles.Right;
        var selectDesktop = new Button { Location = new Point(26, 313), Size = new Size(138, 28), Anchor = AnchorStyles.Bottom | AnchorStyles.Left };
        selectDesktop.Click += delegate { using (var dialog = new OpenFileDialog { Title = SetupText.Get("setup.exe"), Filter = "Codex|ChatGPT.exe" }) if (dialog.ShowDialog(this) == DialogResult.OK) options.Desktop = dialog.FileName; };
        var selectProfile = new Button { Location = new Point(174, 313), Size = new Size(145, 28), Anchor = AnchorStyles.Bottom | AnchorStyles.Left };
        selectProfile.Click += delegate { using (var dialog = new FolderBrowserDialog { Description = SetupText.Get("setup.directory") }) if (dialog.ShowDialog(this) == DialogResult.OK) options.Profile = dialog.SelectedPath; };
        var footer = new Panel { Dock = DockStyle.Bottom, Height = 58, BackColor = Color.FromArgb(245, 246, 248) };
        primary.SetBounds(310, 15, 160, 30);
        primary.Anchor = AnchorStyles.Top | AnchorStyles.Right;
        primary.Click += async delegate { await Execute(options.Uninstall ? "Uninstall" : options.Check || checkOnly ? "Check" : installed ? "Launch" : "Install"); };
        var languageLabel = new Label { Location = new Point(318, 29), Size = new Size(100, 24), TextAlign = ContentAlignment.MiddleRight };
        language.SetBounds(426, 28, 148, 28);
        language.Anchor = languageLabel.Anchor = AnchorStyles.Top | AnchorStyles.Right;
        language.DropDownStyle = ComboBoxStyle.DropDownList;
        language.Items.AddRange(new object[] { SetupText.Get("auto"), "简体中文", "繁體中文", "English" });
        language.SelectedIndexChanged += delegate {
            int index = language.SelectedIndex;
            if (index < 0) return;
            options.Language = SetupText.Languages[index];
            SetupText.Select(options.Language);
            languageLabel.Text = language.AccessibleName = SetupText.Get("language");
            if (!language.Items[0].Equals(SetupText.Get("auto"))) language.Items[0] = SetupText.Get("auto");
            string action = SetupText.Get(options.Uninstall ? "setup.remove" : options.Check ? "setup.check" : "setup.install");
            Text = "GTAM " + installer.Version + " · " + action;
            heading.Text = options.Check ? action : action + " GTAM";
            description.Text = SetupText.Get(options.Uninstall ? "setup.removeHelp" : "setup.installHelp");
            status.Text = SetupText.Get(options.Uninstall ? "setup.quit" : options.Check ? "setup.check" : "setup.start");
            selectDesktop.Text = SetupText.Get("setup.pick");
            selectProfile.Text = SetupText.Get("setup.profile");
            primary.Text = action;
            close.Text = SetupText.Get("close");
        };
        language.SelectedIndex = Array.IndexOf(SetupText.Languages, options.Language);
        close.SetBounds(480, 15, 94, 30);
        close.Anchor = AnchorStyles.Top | AnchorStyles.Right;
        close.Click += delegate { Close(); };
        Controls.AddRange(new Control[] { heading, languageLabel, language, description, status, progress, log, selectDesktop, selectProfile, footer });
        // Anchor the buttons only after docking has established the footer width.
        footer.Controls.AddRange(new Control[] { primary, close });
        FormClosing += delegate(object sender, FormClosingEventArgs e) { if (busy) e.Cancel = true; };
    }
    private void ShowLaunchGuidance()
    {
        if (IsDisposed || Disposing) return;
        if (InvokeRequired) { BeginInvoke(new Action(ShowLaunchGuidance)); return; }
        status.Text = SetupText.Get("setup.autoLaunch");
        status.Refresh();
    }
    private void Append(string text)
    {
        if (IsDisposed || Disposing) return;
        if (InvokeRequired) { BeginInvoke(new Action<string>(Append), text); return; }
        log.AppendText(text + Environment.NewLine);
    }
    private static bool QueryTimedOut(Dictionary<string, object> result)
    {
        return new[] { "native", "agent", "handoff" }.Any(area => {
            string reason = Installer.State(result, area, "reason");
            return reason == "desktop_process_timeout" || reason == "native_status_timeout";
        });
    }
    internal static string WaitingMessage(Dictionary<string, object> result)
    {
        string native = Installer.State(result, "native");
        if (native == "pending_restart" || Installer.State(result, "hooks") == "review_required") return null;
        if (QueryTimedOut(result)) return SetupText.Get("setup.waitQuery");
        if (native != "connected") return null;
        if (Installer.State(result, "agent", "reason") == "monitor_identity_changed") return SetupText.Get("setup.waitHandoff");
        if (Installer.State(result, "agent") != "running") return null;
        string handoff = Installer.State(result, "handoff");
        if (handoff == "pending_chat") return SetupText.Get("setup.waitChat");
        if (handoff == "unverified" && Installer.State(result, "handoff", "reason") == "control_owner_unavailable")
            return SetupText.Get("setup.waitHandoff");
        if (handoff == "connected" && Installer.State(result, "appTools") == "pending_chat") return SetupText.Get("setup.waitTools");
        return null;
    }
    internal static string CompletionMessage(string action, string native, string hooks, string handoff)
    {
        if (action != "Install" && native == "connected")
        {
            if (hooks == "review_required") return SetupText.Get("setup.review");
            if (handoff == "unverified") return SetupText.Get("setup.handoffUnverified");
            return SetupText.Get(handoff == "connected" ? "setup.connected" : "setup.openChat");
        }

        string heading = action == "Install" ? SetupText.Get("setup.done") + " " : "";
        if (native == "connected") heading += SetupText.Get("setup.native");
        else if (native == "pending_restart") heading += SetupText.Get("setup.pending");
        else heading += SetupText.Get("setup.unknown");
        return heading + Environment.NewLine + SetupText.Get("setup.trust")
            + Environment.NewLine + SetupText.Get("setup.restart");
    }

    private async Task ShowConnection(string action, Dictionary<string, object> result)
    {
        var elapsed = Stopwatch.StartNew();
        while (!IsDisposed)
        {
            string native = Installer.State(result, "native");
            string agent = Installer.State(result, "agent");
            string handoff = Installer.State(result, "handoff");
            string tools = Installer.State(result, "appTools");
            string hooks = Installer.State(result, "hooks");
            Append(String.Format(SetupText.Get("setup.report"), native, agent, handoff, tools, hooks));
            checkOnly = options.Check || (action != "Install" && native == "connected");
            primary.Text = SetupText.Get(checkOnly ? "setup.check" : "setup.launch");
            string waiting = action == "Install" ? null : WaitingMessage(result);
            if (waiting == null || elapsed.Elapsed + TimeSpan.FromMilliseconds(RecheckDelayMs) >= HandoffWindow)
            {
                status.Text = CompletionMessage(action, native, hooks, handoff);
                if (action != "Install" && native == "connected" && hooks != "review_required")
                {
                    if (agent != "running") status.Text = SetupText.Get("setup.agentUnverified");
                    else if (handoff == "connected" && tools != "connected") status.Text = SetupText.Get("setup.toolsPending");
                }
                if (waiting != null && QueryTimedOut(result)) status.Text = SetupText.Get("setup.queryTimeout");
                else if (waiting != null) status.Text += Environment.NewLine + SetupText.Get("setup.waitEnded");
                return;
            }
            status.Text = waiting;
            busy = false;
            close.Enabled = true;
            await Task.Delay(RecheckDelayMs);
            if (IsDisposed) return;
            // Never replay Launch or Install during a recheck, even if Desktop exits.
            result = await Task.Run(() => installer.Run("Check"));
        }
    }

    private async Task Execute(string action)
    {
        busy = true;
        language.Enabled = false;
        primary.Enabled = false;
        close.Enabled = false;
        progress.Style = ProgressBarStyle.Marquee;
        if (action == "Install")
        {
            status.Text = SetupText.Get("setup.installing");
            if (!options.NoLaunch) status.Text += Environment.NewLine + SetupText.Get("setup.hooksHint");
        }
        else status.Text = SetupText.Get(action == "Check" ? "setup.checking" : action == "Uninstall" ? "setup.removing" : "setup.connect");
        try
        {
            var result = await Task.Run(() => installer.Run(action));
            if (action == "Uninstall") { status.Text = SetupText.Get("setup.removed"); primary.Visible = false; }
            else
            {
                installed = true;
                await ShowConnection(action, result);
            }
        }
        catch (Exception error) { status.Text = error.Message; Append(error.ToString()); Environment.ExitCode = 1; }
        finally { busy = false; language.Enabled = !installed && primary.Visible; primary.Enabled = true; close.Enabled = true; progress.Style = ProgressBarStyle.Blocks; }
    }
}

internal static class Program
{
    [STAThread]
    private static int Main(string[] args)
    {
        try
        {
            var options = new SetupOptions(args);
            if (options.Silent || options.Verify)
            {
                Directory.CreateDirectory(options.Root);
                using (var log = new StreamWriter(Path.Combine(options.Root, "setup.log"), true, new UTF8Encoding(false)))
                {
                    var installer = new Installer(options, line => { lock (log) { log.WriteLine(line); log.Flush(); } });
                    try { installer.Run(options.Verify ? "Verify" : options.Uninstall ? "Uninstall" : options.Check ? "Check" : "Install"); }
                    catch (Exception error) { log.WriteLine(error.ToString()); return 1; }
                }
                return 0;
            }
            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);
            Application.Run(new SetupWindow(options));
            return Environment.ExitCode;
        }
        catch (Exception error)
        {
            if (!args.Contains("--silent")) MessageBox.Show(error.Message, "GTAM", MessageBoxButtons.OK, MessageBoxIcon.Error);
            return 1;
        }
    }
}
