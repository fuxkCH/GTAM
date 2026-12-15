using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.IO;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Text;
using System.Web.Script.Serialization;

// Resolve the registered Store package even when Desktop starts before the Agent.
internal static class ControlLauncher
{
    [StructLayout(LayoutKind.Sequential)] private struct BasicLimits {
        public long ProcessTime, JobTime;
        public uint Flags;
        public UIntPtr MinimumWorkingSet, MaximumWorkingSet;
        public uint ActiveProcesses;
        public UIntPtr Affinity;
        public uint PriorityClass, SchedulingClass;
    }
    [StructLayout(LayoutKind.Sequential)] private struct IoCounters {
        public ulong ReadOperations, WriteOperations, OtherOperations, ReadBytes, WriteBytes, OtherBytes;
    }
    [StructLayout(LayoutKind.Sequential)] private struct ExtendedLimits {
        public BasicLimits Basic;
        public IoCounters Io;
        public UIntPtr ProcessMemory, JobMemory, PeakProcessMemory, PeakJobMemory;
    }
    [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)] private struct StartupInfo {
        public int Size;
        public string Reserved, Desktop, Title;
        public uint X, Y, XSize, YSize, XChars, YChars, Fill, Flags;
        public ushort ShowWindow, ReservedBytes;
        public IntPtr ReservedPointer, Input, Output, Error;
    }
    [StructLayout(LayoutKind.Sequential)] private struct StartupInfoEx {
        public StartupInfo Startup;
        public IntPtr Attributes;
    }
    [StructLayout(LayoutKind.Sequential)] private struct ProcessInfo {
        public IntPtr Process, Thread;
        public uint ProcessId, ThreadId;
    }
    [DllImport("kernel32.dll", SetLastError=true, CharSet=CharSet.Unicode)] private static extern IntPtr CreateJobObject(IntPtr security, string name);
    [DllImport("kernel32.dll", SetLastError=true)] private static extern bool SetInformationJobObject(IntPtr job, int type, ref ExtendedLimits limits, uint size);
    [DllImport("kernel32.dll", SetLastError=true)] private static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
    [DllImport("kernel32.dll", SetLastError=true)] private static extern bool InitializeProcThreadAttributeList(IntPtr list, int count, int flags, ref IntPtr size);
    [DllImport("kernel32.dll", SetLastError=true)] private static extern bool UpdateProcThreadAttribute(IntPtr list, uint flags, IntPtr attribute, IntPtr value, IntPtr size, IntPtr previous, IntPtr returned);
    [DllImport("kernel32.dll")] private static extern void DeleteProcThreadAttributeList(IntPtr list);
    [DllImport("kernel32.dll", SetLastError=true, CharSet=CharSet.Unicode)] private static extern bool CreateProcess(string application, StringBuilder command, IntPtr processSecurity, IntPtr threadSecurity, bool inherit, uint flags, IntPtr environment, string directory, ref StartupInfoEx startup, out ProcessInfo process);
    [DllImport("kernel32.dll", SetLastError=true)] private static extern bool DuplicateHandle(IntPtr sourceProcess, IntPtr source, IntPtr targetProcess, out IntPtr target, uint access, bool inherit, uint options);
    [DllImport("kernel32.dll")] private static extern IntPtr GetCurrentProcess();
    [DllImport("kernel32.dll", SetLastError=true)] private static extern IntPtr GetStdHandle(int id);
    [DllImport("kernel32.dll", SetLastError=true)] private static extern uint ResumeThread(IntPtr thread);
    [DllImport("kernel32.dll", SetLastError=true)] private static extern uint WaitForSingleObject(IntPtr handle, uint timeout);
    [DllImport("kernel32.dll", SetLastError=true)] private static extern bool GetExitCodeProcess(IntPtr process, out uint code);
    [DllImport("kernel32.dll", SetLastError=true)] private static extern bool TerminateProcess(IntPtr process, uint code);
    [DllImport("kernel32.dll")] private static extern bool CloseHandle(IntPtr handle);

    private static void Check(bool success, string operation) {
        if (!success) throw new Win32Exception(Marshal.GetLastWin32Error(), operation);
    }
    private static string FileSetting(Dictionary<string,object> settings, string key) {
        object value;
        string text=settings.TryGetValue(key,out value) ? value as string : null;
        if (String.IsNullOrEmpty(text) || !Path.IsPathRooted(text) || Path.GetPathRoot(text).Length<3 || !File.Exists(text)) throw new InvalidDataException(key+" must name an existing absolute file");
        return Path.GetFullPath(text);
    }
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode, ExactSpelling=true)]
    private static extern int GetPackagesByPackageFamily(string family, ref uint count, IntPtr names, ref uint length, IntPtr buffer);
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode, ExactSpelling=true)]
    private static extern int GetPackagePathByFullName(string name, ref uint length, StringBuilder path);

    private static void ResolveStorePaths(Dictionary<string,object> settings) {
        object family;
        if (!settings.TryGetValue("packageFamilyName", out family) || family == null ||
            !family.ToString().StartsWith("OpenAI.Codex_", StringComparison.OrdinalIgnoreCase)) return;
        const int insufficientBuffer = 122;
        uint count = 0, length = 0;
        if (GetPackagesByPackageFamily((string)family, ref count, IntPtr.Zero, ref length, IntPtr.Zero) != insufficientBuffer || count != 1) return;
        IntPtr buffer = Marshal.AllocHGlobal(checked((int)length * sizeof(char)));
        try {
            IntPtr name;
            if (GetSinglePackage((string)family, ref count, out name, ref length, buffer) != 0 || count != 1) return;
            string fullName = Marshal.PtrToStringUni(name);
            length = 0;
            if (GetPackagePathByFullName(fullName, ref length, null) != insufficientBuffer) return;
            var directory = new StringBuilder(checked((int)length));
            if (GetPackagePathByFullName(fullName, ref length, directory) != 0) return;
            string app = Path.Combine(directory.ToString(), "app");
            string native = Path.Combine(app, "resources", "codex.exe");
            if (!File.Exists(Path.Combine(app, "ChatGPT.exe")) || !File.Exists(native) || new FileInfo(native).Length == 0) return;
            settings["nativePath"] = native;
            object storeNode;
            if (settings.TryGetValue("useStoreNode", out storeNode) && true.Equals(storeNode))
                settings["nodePath"] = Path.Combine(app, "resources", "cua_node", "bin", "node.exe");
        } finally { Marshal.FreeHGlobal(buffer); }
    }
    [DllImport("kernel32.dll", EntryPoint="GetPackagesByPackageFamily", CharSet=CharSet.Unicode, ExactSpelling=true)]
    private static extern int GetSinglePackage(string family, ref uint count, out IntPtr name, ref uint length, IntPtr buffer);

    private static string Quote(string value) {
        var result=new StringBuilder("\"");
        int slashes=0;
        foreach (char c in value) {
            if (c=='\\') { slashes++; continue; }
            result.Append('\\',c=='\"' ? slashes*2+1 : slashes);
            result.Append(c); slashes=0;
        }
        return result.Append('\\',slashes*2).Append('"').ToString();
    }
    private static int Run(string[] args) {
        string configuration=Path.Combine(Path.GetDirectoryName(Assembly.GetExecutingAssembly().Location),"control-launcher.json");
        var settings=new JavaScriptSerializer().Deserialize<Dictionary<string,object>>(File.ReadAllText(configuration,Encoding.UTF8));
        ResolveStorePaths(settings);
        string node=FileSetting(settings,"nodePath"), gateway=FileSetting(settings,"gatewayPath"), native=FileSetting(settings,"nativePath");
        object timeout;
        if (!settings.TryGetValue("startupTimeoutMs",out timeout) || !(timeout is int) || (int)timeout<=0) throw new InvalidDataException("startupTimeoutMs must be a positive integer");
        var command=new StringBuilder(Quote(node)+" "+Quote(gateway)+" "+Quote(native)+" "+timeout+" --");
        foreach (string arg in args) command.Append(' ').Append(Quote(arg));
        IntPtr job=IntPtr.Zero, attributes=IntPtr.Zero, handles=IntPtr.Zero;
        var inherited=new IntPtr[3]; var process=new ProcessInfo(); bool attributesReady=false, completed=false;
        try {
            job=CreateJobObject(IntPtr.Zero,null); Check(job!=IntPtr.Zero,"CreateJobObject");
            var limits=new ExtendedLimits(); limits.Basic.Flags=0x2000; // KILL_ON_JOB_CLOSE; the job handle is never inherited.
            Check(SetInformationJobObject(job,9,ref limits,(uint)Marshal.SizeOf(typeof(ExtendedLimits))),"SetInformationJobObject");
            for (int i=0;i<3;i++) {
                IntPtr original=GetStdHandle(-10-i);
                if (original==IntPtr.Zero || original==new IntPtr(-1)) throw new InvalidDataException("Missing standard stream");
                Check(DuplicateHandle(GetCurrentProcess(),original,GetCurrentProcess(),out inherited[i],0,true,2),"DuplicateHandle");
            }
            IntPtr size=IntPtr.Zero; InitializeProcThreadAttributeList(IntPtr.Zero,1,0,ref size);
            attributes=Marshal.AllocHGlobal(size); Check(InitializeProcThreadAttributeList(attributes,1,0,ref size),"InitializeProcThreadAttributeList"); attributesReady=true;
            handles=Marshal.AllocHGlobal(IntPtr.Size*3);
            for (int i=0;i<3;i++) Marshal.WriteIntPtr(handles,i*IntPtr.Size,inherited[i]);
            Check(UpdateProcThreadAttribute(attributes,0,new IntPtr(0x20002),handles,new IntPtr(IntPtr.Size*3),IntPtr.Zero,IntPtr.Zero),"UpdateProcThreadAttribute");
            var startup=new StartupInfoEx(); startup.Startup.Size=Marshal.SizeOf(typeof(StartupInfoEx)); startup.Startup.Flags=0x100;
            startup.Startup.Input=inherited[0]; startup.Startup.Output=inherited[1]; startup.Startup.Error=inherited[2]; startup.Attributes=attributes;
            // Suspend before the first instruction. A failed job assignment cannot leave an unprotected gateway running.
            Check(CreateProcess(node,command,IntPtr.Zero,IntPtr.Zero,true,0x08080004,IntPtr.Zero,null,ref startup,out process),"CreateProcess");
            Check(AssignProcessToJobObject(job,process.Process),"AssignProcessToJobObject");
            Check(ResumeThread(process.Thread)!=UInt32.MaxValue,"ResumeThread");
            Check(WaitForSingleObject(process.Process,UInt32.MaxValue)==0,"WaitForSingleObject");
            uint code; Check(GetExitCodeProcess(process.Process,out code),"GetExitCodeProcess"); completed=true;
            return unchecked((int)code);
        } finally {
            if (!completed && process.Process!=IntPtr.Zero) { TerminateProcess(process.Process,1); WaitForSingleObject(process.Process,(uint)(int)timeout); }
            if (job!=IntPtr.Zero) CloseHandle(job);
            if (process.Thread!=IntPtr.Zero) CloseHandle(process.Thread);
            if (process.Process!=IntPtr.Zero) CloseHandle(process.Process);
            if (attributesReady) DeleteProcThreadAttributeList(attributes);
            if (attributes!=IntPtr.Zero) Marshal.FreeHGlobal(attributes);
            if (handles!=IntPtr.Zero) Marshal.FreeHGlobal(handles);
            foreach (IntPtr handle in inherited) if (handle!=IntPtr.Zero) CloseHandle(handle);
        }
    }
    private static int Main(string[] args) {
        try { return Run(args); }
        catch (Exception error) { Console.Error.WriteLine("control-launcher: "+error.Message); return 1; }
    }
}
