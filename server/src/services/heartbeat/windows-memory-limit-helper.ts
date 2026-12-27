export const HELPER_SOURCE_END = "END-OF-SOURCE";

export const HELPER_BOOTSTRAP = [
  "$ErrorActionPreference = 'Stop'",
  "$source = New-Object System.Text.StringBuilder",
  `while ($true) { $line = [Console]::In.ReadLine(); if ($null -eq $line) { exit 0 }; if ($line -ceq '${HELPER_SOURCE_END}') { break }; [void]$source.AppendLine($line) }`,
  "Add-Type -TypeDefinition $source.ToString()",
  "[CorpForgeMemoryLimit]::Run()",
].join("; ");

export const HELPER_SOURCE = String.raw`
using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

public static class CorpForgeMemoryLimit {
  const uint LimitProcessMemory = 0x100, LimitJobMemory = 0x200;
  const int AccountingInfoClass = 1, CompletionPortInfoClass = 7, ExtendedLimitInfoClass = 9;
  const uint MessageJobEmpty = 4, MessageNewProcess = 6, MessageExit = 7, MessageAbnormalExit = 8;
  const uint MessageProcessLimit = 9, MessageJobLimit = 10;
  const uint AssignAccess = 0x1101, QueryAccess = 0x1000;
  static readonly IntPtr InvalidHandle = new IntPtr(-1);

  [StructLayout(LayoutKind.Sequential)]
  struct BasicLimits {
    public long PerProcessUserTime, PerJobUserTime;
    public uint LimitFlags;
    public UIntPtr MinimumWorkingSet, MaximumWorkingSet;
    public uint ActiveProcessLimit;
    public UIntPtr Affinity;
    public uint PriorityClass, SchedulingClass;
  }

  [StructLayout(LayoutKind.Sequential)]
  struct ExtendedLimits {
    public BasicLimits Basic;
    public ulong ReadOperations, WriteOperations, OtherOperations, ReadBytes, WriteBytes, OtherBytes;
    public UIntPtr ProcessMemoryLimit, JobMemoryLimit, PeakProcessMemory, PeakJobMemory;
  }

  [StructLayout(LayoutKind.Sequential)]
  struct Accounting {
    public long UserTime, KernelTime, PeriodUserTime, PeriodKernelTime;
    public uint PageFaults, TotalProcesses, ActiveProcesses, TerminatedProcesses;
  }

  [StructLayout(LayoutKind.Sequential)]
  struct CompletionPort { public IntPtr Key, Port; }

  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  struct ProcessEntry {
    public uint Size, Usage, Pid;
    public IntPtr HeapId;
    public uint ModuleId, Threads, ParentPid;
    public int Priority;
    public uint Flags;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)] public string Name;
  }

  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern IntPtr CreateJobObjectW(IntPtr attributes, string name);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool SetInformationJobObject(IntPtr job, int infoClass, ref ExtendedLimits info, int length);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool SetInformationJobObject(IntPtr job, int infoClass, ref CompletionPort info, int length);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool QueryInformationJobObject(IntPtr job, int infoClass, out Accounting info, int length, IntPtr returned);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool IsProcessInJob(IntPtr process, IntPtr job, out bool result);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool GetProcessTimes(IntPtr process, out long created, out long exited, out long kernel, out long user);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern bool QueryFullProcessImageNameW(IntPtr process, uint flags, StringBuilder name, ref uint size);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern IntPtr CreateIoCompletionPort(IntPtr file, IntPtr port, IntPtr key, uint threads);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool GetQueuedCompletionStatus(IntPtr port, out uint message, out IntPtr key, out IntPtr value, uint timeout);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern IntPtr CreateToolhelp32Snapshot(uint flags, uint pid);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern bool Process32FirstW(IntPtr snapshot, ref ProcessEntry entry);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern bool Process32NextW(IntPtr snapshot, ref ProcessEntry entry);
  [DllImport("kernel32.dll")]
  static extern bool CloseHandle(IntPtr handle);

  sealed class Group {
    public long Id;
    public ulong ProcessLimit, JobLimit;
    public readonly Dictionary<long, IntPtr> Jobs = new Dictionary<long, IntPtr>();
    public readonly Dictionary<uint, string> Names = new Dictionary<uint, string>();
    public readonly HashSet<uint> Reported = new HashSet<uint>();
  }

  static readonly object Gate = new object();
  static readonly Dictionary<long, Group> Groups = new Dictionary<long, Group>();
  static readonly Dictionary<long, Group> GroupsByJob = new Dictionary<long, Group>();
  static readonly StreamWriter Output = new StreamWriter(Console.OpenStandardOutput(), new UTF8Encoding(false));
  static IntPtr port;
  static long lastJob;

  static void Send(params object[] fields) {
    Output.Write(string.Join("\t", fields).Replace("\r", " ").Replace("\n", " ") + "\n");
    Output.Flush();
  }

  static IntPtr CreateJob(long key, Group group) {
    IntPtr job = CreateJobObjectW(IntPtr.Zero, null);
    if (job == IntPtr.Zero) throw new Win32Exception();
    try {
      ExtendedLimits limits = new ExtendedLimits();
      limits.Basic.LimitFlags = LimitProcessMemory | LimitJobMemory;
      limits.ProcessMemoryLimit = new UIntPtr(group.ProcessLimit);
      limits.JobMemoryLimit = new UIntPtr(group.JobLimit);
      if (!SetInformationJobObject(job, ExtendedLimitInfoClass, ref limits, Marshal.SizeOf(limits))) throw new Win32Exception();
      CompletionPort completion = new CompletionPort { Key = new IntPtr(key), Port = port };
      if (!SetInformationJobObject(job, CompletionPortInfoClass, ref completion, Marshal.SizeOf(completion))) throw new Win32Exception();
      return job;
    } catch {
      CloseHandle(job);
      throw;
    }
  }

  static string ReadName(uint pid) {
    IntPtr process = OpenProcess(QueryAccess, false, pid);
    if (process == IntPtr.Zero) return null;
    try {
      StringBuilder path = new StringBuilder(1024);
      uint size = (uint)path.Capacity;
      return QueryFullProcessImageNameW(process, 0, path, ref size) ? Path.GetFileName(path.ToString()) : null;
    } finally { CloseHandle(process); }
  }

  static IntPtr OpenForAssignment(uint pid) {
    IntPtr process = OpenProcess(AssignAccess, false, pid);
    if (process == IntPtr.Zero) throw new Win32Exception();
    return process;
  }

  static bool Join(Group group, IntPtr process) {
    bool inside;
    foreach (IntPtr job in group.Jobs.Values) if (IsProcessInJob(process, job, out inside) && inside) return false;
    foreach (IntPtr job in group.Jobs.Values) if (AssignProcessToJobObject(job, process)) return true;
    long key = ++lastJob;
    IntPtr created = CreateJob(key, group);
    if (!AssignProcessToJobObject(created, process)) {
      Win32Exception error = new Win32Exception();
      CloseHandle(created);
      throw error;
    }
    group.Jobs[key] = created;
    GroupsByJob[key] = group;
    return true;
  }

  static long ReadCreated(IntPtr process) {
    long created, exited, kernel, user;
    return GetProcessTimes(process, out created, out exited, out kernel, out user) && exited == 0 ? created : 0;
  }

  static long ReadCreated(uint pid) {
    IntPtr process = OpenProcess(QueryAccess, false, pid);
    if (process == IntPtr.Zero) return 0;
    try { return ReadCreated(process); }
    finally { CloseHandle(process); }
  }

  static List<ProcessEntry> ReadProcesses() {
    List<ProcessEntry> entries = new List<ProcessEntry>();
    IntPtr snapshot = CreateToolhelp32Snapshot(2, 0);
    if (snapshot == InvalidHandle) throw new Win32Exception();
    try {
      ProcessEntry entry = new ProcessEntry();
      entry.Size = (uint)Marshal.SizeOf(entry);
      for (bool more = Process32FirstW(snapshot, ref entry); more; more = Process32NextW(snapshot, ref entry)) entries.Add(entry);
    } finally { CloseHandle(snapshot); }
    return entries;
  }

  static List<uint> ReadDescendants(uint root) {
    List<ProcessEntry> processes = ReadProcesses();
    List<uint> found = new List<uint> { root };
    for (int index = 0; index < found.Count; index++) {
      long parentCreated = ReadCreated(found[index]);
      if (parentCreated == 0) continue;
      foreach (ProcessEntry entry in processes) {
        if (entry.ParentPid != found[index] || found.Contains(entry.Pid)) continue;
        long created = ReadCreated(entry.Pid);
        if (created != 0 && created >= parentCreated) found.Add(entry.Pid);
      }
    }
    found.RemoveAt(0);
    return found;
  }

  static bool IsDescendant(uint pid, uint ancestor) {
    Dictionary<uint, uint> parents = new Dictionary<uint, uint>();
    foreach (ProcessEntry entry in ReadProcesses()) parents[entry.Pid] = entry.ParentPid;
    long created = ReadCreated(pid);
    uint parent;
    while (created != 0 && parents.TryGetValue(pid, out parent)) {
      long parentCreated = ReadCreated(parent);
      if (parentCreated == 0 || parentCreated > created) return false;
      if (parent == ancestor) return true;
      pid = parent;
      created = parentCreated;
    }
    return false;
  }

  static bool JoinDescendant(Group group, uint pid, uint root) {
    IntPtr process = OpenForAssignment(pid);
    try { return IsDescendant(pid, root) && Join(group, process); }
    finally { CloseHandle(process); }
  }

  static int JoinDescendants(Group group, uint root) {
    HashSet<uint> failed = new HashSet<uint>();
    bool changed = true;
    while (changed) {
      changed = false;
      foreach (uint pid in ReadDescendants(root)) {
        if (failed.Contains(pid)) continue;
        try { if (JoinDescendant(group, pid, root)) changed = true; }
        catch (Win32Exception) { failed.Add(pid); }
      }
    }
    int outside = 0;
    foreach (uint pid in failed) if (IsDescendant(pid, root)) outside++;
    return outside;
  }

  static void Limit(string[] fields) {
    long id = long.Parse(fields[1]);
    uint pid = uint.Parse(fields[2]);
    lock (Gate) {
      Group group;
      if (!Groups.TryGetValue(id, out group)) {
        group = new Group { Id = id, ProcessLimit = ulong.Parse(fields[3]), JobLimit = ulong.Parse(fields[4]) };
      }
      IntPtr process = IntPtr.Zero;
      try {
        long latestCreated = DateTimeOffset.FromUnixTimeMilliseconds(long.Parse(fields[6])).ToFileTime();
        process = OpenForAssignment(pid);
        long created = ReadCreated(process);
        if (created > latestCreated) {
          Send("failed", fields[0], "error", "Another process now uses the PID of the agent.");
          return;
        }
        if (created != 0 && !IsDescendant(pid, uint.Parse(fields[5]))) {
          Send("failed", fields[0], ReadCreated(process) == 0 ? "gone" : "error", "The process does not belong to this server.");
          return;
        }
        Join(group, process);
        Groups[id] = group;
        Send("limited", fields[0], JoinDescendants(group, pid));
      } catch (Exception error) {
        Send("failed", fields[0], ReadCreated(pid) == 0 ? "gone" : "error", error.Message);
      } finally {
        if (process != IntPtr.Zero) CloseHandle(process);
      }
    }
  }

  static void Handle(uint message, long key, uint pid) {
    Group group;
    if (!GroupsByJob.TryGetValue(key, out group)) return;
    if (message == MessageNewProcess) {
      string name = ReadName(pid);
      if (name != null) group.Names[pid] = name;
    } else if (message == MessageExit || message == MessageAbnormalExit) {
      group.Names.Remove(pid);
      group.Reported.Remove(pid);
    } else if (message == MessageProcessLimit || message == MessageJobLimit) {
      if (!group.Reported.Add(pid)) return;
      string name;
      if (!group.Names.TryGetValue(pid, out name)) name = ReadName(pid);
      Send("reached", group.Id, message == MessageProcessLimit ? "process" : "run", pid, name);
    } else if (message == MessageJobEmpty) {
      Accounting accounting;
      if (!QueryInformationJobObject(group.Jobs[key], AccountingInfoClass, out accounting, Marshal.SizeOf(typeof(Accounting)), IntPtr.Zero)
        || accounting.ActiveProcesses != 0) return;
      CloseHandle(group.Jobs[key]);
      group.Jobs.Remove(key);
      GroupsByJob.Remove(key);
      if (group.Jobs.Count > 0) return;
      Groups.Remove(group.Id);
      Send("empty", group.Id);
    }
  }

  static void Listen() {
    while (true) {
      uint message;
      IntPtr key, value;
      if (!GetQueuedCompletionStatus(port, out message, out key, out value, 0xFFFFFFFF)) continue;
      lock (Gate) Handle(message, key.ToInt64(), (uint)value.ToInt64());
    }
  }

  public static void Run() {
    port = CreateIoCompletionPort(InvalidHandle, IntPtr.Zero, IntPtr.Zero, 1);
    if (port == IntPtr.Zero) throw new Win32Exception();
    Thread listener = new Thread(Listen);
    listener.IsBackground = true;
    listener.Start();
    lock (Gate) Send("ready");
    string line;
    while ((line = Console.In.ReadLine()) != null) Limit(line.Split('\t'));
  }
}
`;
