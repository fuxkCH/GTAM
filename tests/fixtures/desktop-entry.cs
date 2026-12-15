using System;
using System.Diagnostics;
using System.IO;
using System.Threading;
using System.Web.Script.Serialization;
internal static class DesktopEntryFixture {
 static int Main(string[] args) {
  string root=Environment.GetEnvironmentVariable("GTAM_ENTRY_TEST_ROOT");
  var data=new {args=args,profile=Environment.GetEnvironmentVariable("CODEX_ELECTRON_USER_DATA_PATH"),launcher=Environment.GetEnvironmentVariable("CODEX_CLI_PATH"),nodeRuntime=Environment.GetEnvironmentVariable("CODEX_MCP_NODE_PATH")};
  File.WriteAllText(Path.Combine(root,"desktop-environment.json"),new JavaScriptSerializer().Serialize(data));
  Console.WriteLine("desktop-stdout");
  Console.Error.WriteLine("desktop-stderr");
  int delay;
  if (Int32.TryParse(Environment.GetEnvironmentVariable("GTAM_ENTRY_TEST_DELAY_MS"), out delay)) Thread.Sleep(delay);
  var info=new ProcessStartInfo(data.launcher,"app-server");
  info.UseShellExecute=false;info.CreateNoWindow=true;info.RedirectStandardInput=true;info.RedirectStandardOutput=true;info.RedirectStandardError=true;
  string stop = Path.Combine(root, "stop-desktop");
  string restart = Path.Combine(root, "restart-server");
  while (!File.Exists(stop)) {
   using(var child=Process.Start(info)) {
    child.OutputDataReceived+=(sender,eventArgs)=>{};child.ErrorDataReceived+=(sender,eventArgs)=>{};child.BeginOutputReadLine();child.BeginErrorReadLine();
    child.StandardInput.WriteLine("{\"id\":1,\"method\":\"initialize\",\"params\":{\"clientInfo\":{\"name\":\"gtam-entry-fixture\",\"version\":\"1\"},\"capabilities\":{\"experimentalApi\":true}}}");
    child.StandardInput.WriteLine("{\"method\":\"initialized\"}");
    while (!File.Exists(stop) && !File.Exists(restart) && !child.HasExited) Thread.Sleep(100);
    child.StandardInput.Close();
    if (!child.WaitForExit(5000)) { child.Kill(); child.WaitForExit(); }
   }
   if (!File.Exists(restart)) break;
   File.Move(restart, Path.Combine(root, "server-stopped"));
   // Leave the Desktop alive without an owner through the first --check probe.
   Thread.Sleep(8000);
  }
  return 0;
 }
}
