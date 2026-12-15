using System;
using System.Text;
using System.Collections.Generic;
using System.Runtime.InteropServices;
public static class DirectedInput {
  public delegate bool EnumProc(IntPtr h,IntPtr p);
  [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc cb,IntPtr p);
  [DllImport("user32.dll")] static extern bool EnumChildWindows(IntPtr h,EnumProc cb,IntPtr p);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h,out uint pid);
  [DllImport("user32.dll",CharSet=CharSet.Unicode)] static extern int GetClassName(IntPtr h,StringBuilder s,int n);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern bool IsWindowEnabled(IntPtr h);
  [DllImport("user32.dll")] public static extern bool IsChild(IntPtr parent,IntPtr child);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr h,int command);
  [DllImport("user32.dll")] public static extern IntPtr GetWindow(IntPtr h,uint command);
  [DllImport("user32.dll",CharSet=CharSet.Unicode)] static extern int GetWindowText(IntPtr h,StringBuilder s,int n);
  [DllImport("shell32.dll",CharSet=CharSet.Unicode)] static extern IntPtr ShellExecute(IntPtr h,string operation,string file,string parameters,string directory,int show);
  [DllImport("user32.dll")] static extern bool AttachThreadInput(uint a,uint b,bool attach);
  [DllImport("user32.dll")] static extern IntPtr SetFocus(IntPtr h);
  [DllImport("user32.dll")] static extern uint MapVirtualKey(uint key,uint mode);
  [DllImport("kernel32.dll")] static extern uint GetCurrentThreadId();
  [DllImport("user32.dll")] static extern bool PeekMessage(out Msg m,IntPtr h,uint min,uint max,uint flags);
  [DllImport("user32.dll",SetLastError=true)] static extern IntPtr SendMessageTimeout(IntPtr h,uint message,UIntPtr key,IntPtr lp,uint flags,uint timeout,out UIntPtr result);
  [DllImport("user32.dll")] static extern bool GetLastInputInfo(ref InputInfo info);
  [DllImport("user32.dll",SetLastError=true)] static extern IntPtr OpenInputDesktop(uint flags,bool inherit,uint access);
  [DllImport("user32.dll",CharSet=CharSet.Unicode)] static extern bool GetUserObjectInformation(IntPtr h,int index,StringBuilder name,uint size,out uint required);
  [DllImport("user32.dll")] static extern bool CloseDesktop(IntPtr h);
  [StructLayout(LayoutKind.Sequential)] struct Point {public int X,Y;}
  [StructLayout(LayoutKind.Sequential)] struct Msg {public IntPtr H;public uint M;public UIntPtr W;public IntPtr L;public uint Time;public Point P;public uint Private;}
  [StructLayout(LayoutKind.Sequential)] struct InputInfo {public uint Size,Tick;}
  public static uint LastInputTick() {var i=new InputInfo();i.Size=(uint)Marshal.SizeOf(i);if(!GetLastInputInfo(ref i))throw new InvalidOperationException("last_input_unavailable");return i.Tick;}
  public static uint InputIdleMilliseconds() {return unchecked((uint)Environment.TickCount-LastInputTick());}
  public static bool DesktopAvailable() {
    IntPtr desktop=OpenInputDesktop(0,false,1);if(desktop==IntPtr.Zero)return false;
    try {uint needed;var name=new StringBuilder(256);return GetUserObjectInformation(desktop,2,name,512,out needed) && name.ToString()=="Default";} finally {CloseDesktop(desktop);}
  }
  public static string ClassName(IntPtr h) {var s=new StringBuilder(256);GetClassName(h,s,s.Capacity);return s.ToString();}
  public static string WindowTitle(IntPtr h) {var s=new StringBuilder(512);GetWindowText(h,s,s.Capacity);return s.ToString();}
  public static bool Show(IntPtr h) {
    // SW_SHOWNOACTIVATE also restores minimized windows without stealing input.
    if(IsIconic(h)||!IsWindowVisible(h))ShowWindow(h,4);
    return IsWindowVisible(h) && !IsIconic(h);
  }
  public static bool Open(string executable) {return ShellExecute(IntPtr.Zero,"open",executable,null,null,1).ToInt64()>32;}
  public static IntPtr[] Windows() {var r=new List<IntPtr>();EnumWindows((h,p)=>{r.Add(h);return true;},IntPtr.Zero);return r.ToArray();}
  public static IntPtr[] Children(IntPtr h) {var r=new List<IntPtr>();EnumChildWindows(h,(c,p)=>{r.Add(c);return true;},IntPtr.Zero);return r.ToArray();}
  static bool Key(IntPtr h,uint key,uint character) {
    UIntPtr result;uint down=(MapVirtualKey(key,0)<<16)|1u;if(key==0x28)down|=0x01000000;
    if(SendMessageTimeout(h,0x100,new UIntPtr(key),new IntPtr(down),2,1000,out result)==IntPtr.Zero)return false;
    bool typed=character==0 || SendMessageTimeout(h,0x102,new UIntPtr(character),new IntPtr(down),2,1000,out result)!=IntPtr.Zero;
    return SendMessageTimeout(h,0x101,new UIntPtr(key),new IntPtr(unchecked((int)(down|0xC0000000))),2,1000,out result)!=IntPtr.Zero && typed;
  }
  static bool Attached(IntPtr h,Func<IntPtr,bool> send) {
    uint pid;uint target=GetWindowThreadProcessId(h,out pid),caller=GetCurrentThreadId();Msg m;PeekMessage(out m,IntPtr.Zero,0,0,0);
    if(!AttachThreadInput(caller,target,true))throw new InvalidOperationException("attach_input_failed");
    try {SetFocus(h);return send(h);} finally {AttachThreadInput(caller,target,false);}
  }
  public static bool Slash(IntPtr h) {return Attached(h,w=>Key(w,0xBF,47));}
  public static bool Filter(IntPtr h) {return Attached(h,w=>{foreach(char c in "compact")if(!Key(w,(uint)Char.ToUpperInvariant(c),c))return false;return true;});}
  public static bool ActivateCompact(IntPtr h) {return Attached(h,w=>Key(w,0x28,0)&&Key(w,13,0));}
  public static bool Dismiss(IntPtr h) {return Attached(h,w=>Key(w,27,0));}
}
