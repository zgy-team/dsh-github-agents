using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Cryptography;
using System.Security.Principal;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;

internal static class DgaWorkerNative
{
    private const uint LOGON_WITHOUT_PROFILE = 0;
    private const uint CREATE_SUSPENDED = 0x00000004;
    private const uint CREATE_NEW_PROCESS_GROUP = 0x00000200;
    private const uint CREATE_UNICODE_ENVIRONMENT = 0x00000400;
    private const uint STARTF_USESTDHANDLES = 0x00000100;
    private const uint HANDLE_FLAG_INHERIT = 0x00000001;
    private const uint JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x00002000;
    private const int JobObjectExtendedLimitInformation = 9;
    private const int JobObjectBasicProcessIdList = 3;
    private const uint JOB_OBJECT_QUERY = 0x0004;
    private const uint JOB_OBJECT_TERMINATE = 0x0008;
    private const uint WAIT_OBJECT_0 = 0;
    private const uint PROCESS_TERMINATE = 0x0001;
    private const uint SYNCHRONIZE = 0x00100000;
    private const uint INFINITE = 0xffffffff;
    private const uint RPC_C_AUTHN_WINNT = 10;
    private const uint FWP_ACTION_BLOCK = 0x00001001;
    private const uint FWPM_FILTER_FLAG_PERSISTENT = 1;
    private const uint FWPM_SUBLAYER_FLAG_PERSISTENT = 1;
    private const uint FWP_UINT64 = 4;
    private const uint FWP_SECURITY_DESCRIPTOR_TYPE = 14;
    private const uint FWP_MATCH_EQUAL = 0;
    private const uint FWP_E_NOT_FOUND = 0x80320003;
    private const uint SDDL_REVISION_1 = 1;

    private static readonly Guid ConnectV4 = new Guid("c38d57d1-05a7-4c33-904f-7fbceee60e82");
    private static readonly Guid ConnectV6 = new Guid("4a72393b-319f-44bc-84c3-ba54dcb3b6b4");
    private static readonly Guid AcceptV4 = new Guid("e1cd9fe7-f4b5-4273-96c0-592e487b8650");
    private static readonly Guid AcceptV6 = new Guid("a3b42c97-9f04-4672-b87e-cee9c483257f");
    private static readonly Guid AleUserId = new Guid("af043a0a-b34d-4f86-979c-c90371af6e66");

    public sealed class RunRequest
    {
        public string WorkerId { get; set; }
        public string Root { get; set; }
        public string StatePath { get; set; }
        public string Executable { get; set; }
        public string[] Arguments { get; set; }
        public uint TimeoutMs { get; set; }
        public string WorkingDirectory { get; set; }
        public Dictionary<string, string> Environment { get; set; }
        public string[] ProtectedPaths { get; set; }
        public string StdinPath { get; set; }
        public string StdoutPath { get; set; }
        public string StderrPath { get; set; }
    }

    public sealed class WorkerState
    {
        public string WorkerId { get; set; }
        public string UserName { get; set; }
        public string UserSid { get; set; }
        public string JobName { get; set; }
        public string Root { get; set; }
        public string[] ProtectedPaths { get; set; }
        public int ProcessId { get; set; }
        public string Executable { get; set; }
        public long ProcessStartTicks { get; set; }
        public string StartedAt { get; set; }
        public string EndedAt { get; set; }
        public int? ExitCode { get; set; }
        public string State { get; set; }
        public string StopReason { get; set; }
        public int[] DescendantsAtExit { get; set; }
        public int[] RemainingProcessIds { get; set; }
        public bool TreeStopped { get; set; }
        public string[] NetworkRuleNames { get; set; }
        public string[] ActiveNetworkFilters { get; set; }
        public string NetworkPolicy { get; set; }
        public string IsolationRevision { get; set; }
        public string Error { get; set; }
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct USER_INFO_1
    {
        [MarshalAs(UnmanagedType.LPWStr)] public string UserName;
        [MarshalAs(UnmanagedType.LPWStr)] public string Password;
        public uint PasswordAge;
        public uint Privilege;
        [MarshalAs(UnmanagedType.LPWStr)] public string HomeDirectory;
        [MarshalAs(UnmanagedType.LPWStr)] public string Comment;
        public uint Flags;
        [MarshalAs(UnmanagedType.LPWStr)] public string ScriptPath;
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct STARTUPINFO
    {
        public int cb;
        public string lpReserved;
        public string lpDesktop;
        public string lpTitle;
        public int dwX;
        public int dwY;
        public int dwXSize;
        public int dwYSize;
        public int dwXCountChars;
        public int dwYCountChars;
        public int dwFillAttribute;
        public uint dwFlags;
        public short wShowWindow;
        public short cbReserved2;
        public IntPtr lpReserved2;
        public IntPtr hStdInput;
        public IntPtr hStdOutput;
        public IntPtr hStdError;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct PROCESS_INFORMATION
    {
        public IntPtr hProcess;
        public IntPtr hThread;
        public int dwProcessId;
        public int dwThreadId;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct JOBOBJECT_BASIC_LIMIT_INFORMATION
    {
        public long PerProcessUserTimeLimit;
        public long PerJobUserTimeLimit;
        public uint LimitFlags;
        public UIntPtr MinimumWorkingSetSize;
        public UIntPtr MaximumWorkingSetSize;
        public uint ActiveProcessLimit;
        public UIntPtr Affinity;
        public uint PriorityClass;
        public uint SchedulingClass;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct IO_COUNTERS
    {
        public ulong ReadOperationCount;
        public ulong WriteOperationCount;
        public ulong OtherOperationCount;
        public ulong ReadTransferCount;
        public ulong WriteTransferCount;
        public ulong OtherTransferCount;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION
    {
        public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation;
        public IO_COUNTERS IoInfo;
        public UIntPtr ProcessMemoryLimit;
        public UIntPtr JobMemoryLimit;
        public UIntPtr PeakProcessMemoryUsed;
        public UIntPtr PeakJobMemoryUsed;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct FWPM_SUBLAYER0
    {
        public Guid subLayerKey;
        public FWPM_DISPLAY_DATA0 displayData;
        public uint flags;
        public IntPtr providerKey;
        public FWP_BYTE_BLOB providerData;
        public ushort weight;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct FWPM_DISPLAY_DATA0
    {
        public IntPtr name;
        public IntPtr description;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct FWPM_SESSION0
    {
        public Guid sessionKey;
        public FWPM_DISPLAY_DATA0 displayData;
        public uint flags;
        public uint txnWaitTimeoutInMSec;
        public uint processId;
        public IntPtr sid;
        public IntPtr username;
        public int kernelMode;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct FWP_BYTE_BLOB
    {
        public uint size;
        public IntPtr data;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct FWP_VALUE0
    {
        public uint type;
        public IntPtr value;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct FWP_CONDITION_VALUE0
    {
        public uint type;
        public IntPtr value;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct FWPM_FILTER_CONDITION0
    {
        public Guid fieldKey;
        public uint matchType;
        public FWP_CONDITION_VALUE0 conditionValue;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct FWPM_ACTION0
    {
        public uint type;
        public Guid filterType;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct FWPM_FILTER0
    {
        public Guid filterKey;
        public FWPM_DISPLAY_DATA0 displayData;
        public uint flags;
        public IntPtr providerKey;
        public FWP_BYTE_BLOB providerData;
        public Guid layerKey;
        public Guid subLayerKey;
        public FWP_VALUE0 weight;
        public uint numFilterConditions;
        public IntPtr filterCondition;
        public FWPM_ACTION0 action;
        public ulong rawContext;
        public IntPtr reserved;
        public ulong filterId;
        public FWP_VALUE0 effectiveWeight;
    }

    [DllImport("netapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern int NetUserAdd(string serverName, uint level, ref USER_INFO_1 buffer, out uint parameterError);

    [DllImport("netapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern int NetUserDel(string serverName, string userName);

    [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool CreateProcessWithLogonW(string userName, string domain, string password, uint logonFlags, string applicationName, StringBuilder commandLine, uint creationFlags, IntPtr environment, string currentDirectory, ref STARTUPINFO startupInfo, out PROCESS_INFORMATION processInformation);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern IntPtr CreateJobObject(IntPtr jobAttributes, string name);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern IntPtr OpenJobObject(uint desiredAccess, bool inheritHandle, string name);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool SetInformationJobObject(IntPtr job, int informationClass, ref JOBOBJECT_EXTENDED_LIMIT_INFORMATION information, uint informationLength);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool TerminateJobObject(IntPtr job, uint exitCode);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool QueryInformationJobObject(IntPtr job, int informationClass, IntPtr information, uint informationLength, out uint returnLength);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern uint WaitForSingleObject(IntPtr handle, uint milliseconds);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GetExitCodeProcess(IntPtr process, out int exitCode);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GetProcessTimes(IntPtr process, out long creationTime, out long exitTime, out long kernelTime, out long userTime);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr OpenProcess(uint desiredAccess, bool inheritHandle, int processId);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool TerminateProcess(IntPtr process, uint exitCode);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern uint ResumeThread(IntPtr thread);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool CloseHandle(IntPtr handle);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool SetHandleInformation(IntPtr handle, uint mask, uint flags);

    [DllImport("fwpuclnt.dll", CharSet = CharSet.Unicode)]
    private static extern uint FwpmEngineOpen0(string serverName, uint authnService, IntPtr authIdentity, ref FWPM_SESSION0 session, out IntPtr engineHandle);

    [DllImport("fwpuclnt.dll")]
    private static extern uint FwpmEngineClose0(IntPtr engineHandle);

    [DllImport("fwpuclnt.dll")]
    private static extern uint FwpmFilterAdd0(IntPtr engineHandle, ref FWPM_FILTER0 filter, IntPtr securityDescriptor, out ulong id);

    [DllImport("fwpuclnt.dll")]
    private static extern uint FwpmFilterDeleteByKey0(IntPtr engineHandle, ref Guid key);

    [DllImport("fwpuclnt.dll")]
    private static extern uint FwpmSubLayerAdd0(IntPtr engineHandle, ref FWPM_SUBLAYER0 subLayer, IntPtr securityDescriptor);

    [DllImport("fwpuclnt.dll")]
    private static extern uint FwpmSubLayerDeleteByKey0(IntPtr engineHandle, ref Guid key);

    [DllImport("fwpuclnt.dll")]
    private static extern uint FwpmFilterGetByKey0(IntPtr engineHandle, ref Guid key, out IntPtr filter);

    [DllImport("fwpuclnt.dll")]
    private static extern uint FwpmSubLayerGetByKey0(IntPtr engineHandle, ref Guid key, out IntPtr subLayer);

    [DllImport("fwpuclnt.dll")]
    private static extern void FwpmFreeMemory0(ref IntPtr memory);

    [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool ConvertStringSecurityDescriptorToSecurityDescriptorW(string stringSecurityDescriptor, uint revision, out IntPtr securityDescriptor, out uint securityDescriptorSize);

    [DllImport("kernel32.dll")]
    private static extern IntPtr LocalFree(IntPtr memory);

    private static JavaScriptSerializer Json()
    {
        JavaScriptSerializer serializer = new JavaScriptSerializer();
        serializer.MaxJsonLength = 4 * 1024 * 1024;
        return serializer;
    }

    private static void WriteJson(string path, object value)
    {
        string fullPath = Path.GetFullPath(path);
        string parent = Path.GetDirectoryName(fullPath);
        if (!Directory.Exists(parent)) Directory.CreateDirectory(parent);
        string temporary = fullPath + ".tmp-" + Guid.NewGuid().ToString("N");
        File.WriteAllText(temporary, Json().Serialize(value), new UTF8Encoding(false));
        if (File.Exists(fullPath))
        {
            File.Replace(temporary, fullPath, null);
        }
        else
        {
            File.Move(temporary, fullPath);
        }
    }

    private static T ReadJson<T>(string path)
    {
        return Json().Deserialize<T>(File.ReadAllText(path, Encoding.UTF8));
    }

    private static void Require(bool condition, string message)
    {
        if (!condition) throw new InvalidOperationException(message);
    }

    private static void RequireWin32(bool result, string operation)
    {
        if (!result) throw new Win32Exception(Marshal.GetLastWin32Error(), operation);
    }

    private static void RequireJsonPath(string path)
    {
        Require(!String.IsNullOrEmpty(path), "A native evidence path is required");
        Require(Path.GetFullPath(path).Length <= 220, "Native evidence path exceeds the verified limit");
    }

    private static bool StopUnassignedProcess(WorkerState state)
    {
        if (state.ProcessId == 0) return true;
        if (state.ProcessStartTicks == 0) return false;
        IntPtr process = OpenProcess(PROCESS_TERMINATE | SYNCHRONIZE, false, state.ProcessId);
        if (process == IntPtr.Zero)
        {
            if (Marshal.GetLastWin32Error() == 87) return true;
            RequireWin32(false, "OpenProcess recovery");
        }
        try
        {
            long created;
            long exited;
            long kernel;
            long user;
            RequireWin32(GetProcessTimes(process, out created, out exited, out kernel, out user), "GetProcessTimes recovery");
            if (DateTime.FromFileTimeUtc(created).Ticks != state.ProcessStartTicks)
            {
                state.Error = "Worker PID identity changed; manual reconciliation required";
                return false;
            }
            if (WaitForSingleObject(process, 0) == WAIT_OBJECT_0) return true;
            RequireWin32(TerminateProcess(process, 1), "TerminateProcess recovery");
            return WaitForSingleObject(process, 10000) == WAIT_OBJECT_0;
        }
        finally
        {
            CloseHandle(process);
        }
    }

    private static void RequireWfp(uint result, string operation)
    {
        if (result != 0) throw new InvalidOperationException(operation + " failed with WFP error 0x" + result.ToString("x8"));
    }

    private static bool IsInside(string root, string candidate)
    {
        string fullRoot = Path.GetFullPath(root).TrimEnd(Path.DirectorySeparatorChar);
        string prefix = fullRoot + Path.DirectorySeparatorChar;
        string full = Path.GetFullPath(candidate);
        return full.Equals(fullRoot, StringComparison.OrdinalIgnoreCase) || full.StartsWith(prefix, StringComparison.OrdinalIgnoreCase);
    }

    private static string RandomPassword()
    {
        byte[] bytes = new byte[32];
        using (RandomNumberGenerator random = RandomNumberGenerator.Create()) random.GetBytes(bytes);
        return Convert.ToBase64String(bytes) + "!aA1";
    }

    private static string WorkerUserName(Guid workerId)
    {
        // Local SAM account names are limited to 20 characters. Keep the full
        // worker ID in the state, job and WFP rule names, while using a shorter
        // display/account name.
        return "dga-" + workerId.ToString("N").Substring(0, 16);
    }

    private static string CreateUser(string name, out string password)
    {
        password = RandomPassword();
        USER_INFO_1 info = new USER_INFO_1();
        info.UserName = name;
        info.Password = password;
        info.Privilege = 1;
        info.Comment = "Disposable DGA worker identity";
        info.Flags = 0x0001 | 0x10000;
        uint parameterError;
        int result = NetUserAdd(null, 1, ref info, out parameterError);
        if (result != 0)
        {
            WindowsIdentity identity = WindowsIdentity.GetCurrent();
            bool elevated = new WindowsPrincipal(identity).IsInRole(WindowsBuiltInRole.Administrator);
            throw new Win32Exception(result, "NetUserAdd failed: error " + result + ", parameter " + parameterError + ", user " + identity.Name + ", elevated " + elevated);
        }
        return name;
    }

    private static SecurityIdentifier UserSid(string userName)
    {
        return (SecurityIdentifier)new NTAccount(userName).Translate(typeof(SecurityIdentifier));
    }

    private static void PreparePrivateDirectory(string path, SecurityIdentifier sid)
    {
        Directory.CreateDirectory(path);
        DirectorySecurity security = new DirectorySecurity();
        security.SetAccessRuleProtection(true, false);
        security.AddAccessRule(new FileSystemAccessRule(new SecurityIdentifier(WellKnownSidType.LocalSystemSid, null), FileSystemRights.FullControl, InheritanceFlags.ContainerInherit | InheritanceFlags.ObjectInherit, PropagationFlags.None, AccessControlType.Allow));
        security.AddAccessRule(new FileSystemAccessRule(new SecurityIdentifier(WellKnownSidType.BuiltinAdministratorsSid, null), FileSystemRights.FullControl, InheritanceFlags.ContainerInherit | InheritanceFlags.ObjectInherit, PropagationFlags.None, AccessControlType.Allow));
        security.AddAccessRule(new FileSystemAccessRule(sid, FileSystemRights.FullControl, InheritanceFlags.ContainerInherit | InheritanceFlags.ObjectInherit, PropagationFlags.None, AccessControlType.Allow));
        Directory.SetAccessControl(path, security);
    }

    private static FileSystemAccessRule DenyRule(string path, SecurityIdentifier sid)
    {
        InheritanceFlags inheritance = Directory.Exists(path) ? InheritanceFlags.ContainerInherit | InheritanceFlags.ObjectInherit : InheritanceFlags.None;
        return new FileSystemAccessRule(sid, FileSystemRights.FullControl, inheritance, PropagationFlags.None, AccessControlType.Deny);
    }

    private static void AddDeny(string path, SecurityIdentifier sid)
    {
        string full = Path.GetFullPath(path);
        Require(Directory.Exists(full) || File.Exists(full), "Protected path does not exist: " + full);
        if (Directory.Exists(full))
        {
            DirectorySecurity security = Directory.GetAccessControl(full);
            security.AddAccessRule(DenyRule(full, sid));
            Directory.SetAccessControl(full, security);
        }
        else
        {
            FileSecurity security = File.GetAccessControl(full);
            security.AddAccessRule(DenyRule(full, sid));
            File.SetAccessControl(full, security);
        }
    }

    private static void RemoveDeny(string path, SecurityIdentifier sid)
    {
        string full = Path.GetFullPath(path);
        if (Directory.Exists(full))
        {
            DirectorySecurity security = Directory.GetAccessControl(full);
            security.RemoveAccessRuleSpecific(DenyRule(full, sid));
            Directory.SetAccessControl(full, security);
        }
        else if (File.Exists(full))
        {
            FileSecurity security = File.GetAccessControl(full);
            security.RemoveAccessRuleSpecific(DenyRule(full, sid));
            File.SetAccessControl(full, security);
        }
    }

    private static IntPtr CreateJob(string name)
    {
        IntPtr job = CreateJobObject(IntPtr.Zero, name);
        RequireWin32(job != IntPtr.Zero, "CreateJobObject");
        JOBOBJECT_EXTENDED_LIMIT_INFORMATION information = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
        information.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        RequireWin32(SetInformationJobObject(job, JobObjectExtendedLimitInformation, ref information, (uint)Marshal.SizeOf(typeof(JOBOBJECT_EXTENDED_LIMIT_INFORMATION))), "SetInformationJobObject");
        return job;
    }

    private static int[] JobProcessIds(IntPtr job)
    {
        if (job == IntPtr.Zero) return new int[0];
        uint capacity = 32;
        for (int attempt = 0; attempt < 4; attempt++)
        {
            uint size = (uint)(16 + capacity * IntPtr.Size);
            IntPtr buffer = Marshal.AllocHGlobal((int)size);
            try
            {
                uint returnLength;
                bool result = QueryInformationJobObject(job, JobObjectBasicProcessIdList, buffer, size, out returnLength);
                if (!result)
                {
                    int error = Marshal.GetLastWin32Error();
                    if (error == 122)
                    {
                        capacity *= 4;
                        continue;
                    }
                    throw new Win32Exception(error, "QueryInformationJobObject");
                }
                uint assigned = (uint)Marshal.ReadInt32(buffer, 0);
                uint listed = (uint)Marshal.ReadInt32(buffer, 4);
                uint count = Math.Min(assigned, Math.Min(listed, capacity));
                int[] ids = new int[count];
                for (int index = 0; index < count; index++) ids[index] = Marshal.ReadIntPtr(buffer, 8 + index * IntPtr.Size).ToInt32();
                return ids;
            }
            finally
            {
                Marshal.FreeHGlobal(buffer);
            }
        }
        throw new InvalidOperationException("Could not enumerate job processes");
    }

    private static bool WaitForJobEmpty(IntPtr job, int timeoutMs)
    {
        int elapsed = 0;
        while (elapsed <= timeoutMs)
        {
            if (JobProcessIds(job).Length == 0) return true;
            Thread.Sleep(100);
            elapsed += 100;
        }
        return false;
    }

    private static IntPtr OpenNetworkSession()
    {
        FWPM_SESSION0 session = new FWPM_SESSION0();
        session.sessionKey = Guid.NewGuid();
        session.txnWaitTimeoutInMSec = 5000;
        session.processId = (uint)Process.GetCurrentProcess().Id;
        session.displayData.name = Marshal.StringToHGlobalUni("DGA disposable worker");
        IntPtr engine;
        try
        {
            RequireWfp(FwpmEngineOpen0(null, RPC_C_AUTHN_WINNT, IntPtr.Zero, ref session, out engine), "FwpmEngineOpen0");
        }
        finally
        {
            Marshal.FreeHGlobal(session.displayData.name);
        }
        return engine;
    }

    private static Guid WorkerObjectKey(Guid workerId, byte index)
    {
        byte[] bytes = workerId.ToByteArray();
        bytes[10] = 0x44;
        bytes[11] = 0x47;
        bytes[12] = 0x41;
        bytes[13] = 0x4e;
        bytes[14] = 0x00;
        bytes[15] = index;
        return new Guid(bytes);
    }

    private static string[] NetworkNames(Guid workerId)
    {
        string prefix = FirewallPrefix(workerId);
        return new string[] {
            prefix + "-out", prefix + "-in",
            "wfp:" + WorkerObjectKey(workerId, 1), "wfp:" + WorkerObjectKey(workerId, 2),
            "wfp:" + WorkerObjectKey(workerId, 3), "wfp:" + WorkerObjectKey(workerId, 4)
        };
    }

    private static string[] ActiveNetworkFilters(Guid workerId)
    {
        IntPtr engine = OpenNetworkSession();
        List<string> active = new List<string>();
        try
        {
            for (byte index = 0; index <= 4; index++)
            {
                Guid key = WorkerObjectKey(workerId, index);
                IntPtr value = IntPtr.Zero;
                uint result = index == 0 ? FwpmSubLayerGetByKey0(engine, ref key, out value) : FwpmFilterGetByKey0(engine, ref key, out value);
                uint absent = index == 0 ? 0x80320007u : 0x80320003u;
                if (result == absent || result == FWP_E_NOT_FOUND) continue;
                RequireWfp(result, "Query WFP object " + key);
                active.Add((index == 0 ? "wfp-sublayer:" : "wfp:") + key);
                FwpmFreeMemory0(ref value);
            }
            return active.ToArray();
        }
        finally
        {
            FwpmEngineClose0(engine);
        }
    }

    private static void RemoveNetworkFilters(Guid workerId)
    {
        IntPtr engine = OpenNetworkSession();
        try
        {
            for (byte index = 1; index <= 4; index++)
            {
                Guid key = WorkerObjectKey(workerId, index);
                uint result = FwpmFilterDeleteByKey0(engine, ref key);
                RequireWfp(result == 0x80320003 || result == FWP_E_NOT_FOUND ? 0 : result, "FwpmFilterDeleteByKey0 " + key);
            }
            Guid subLayer = WorkerObjectKey(workerId, 0);
            uint subLayerResult = FwpmSubLayerDeleteByKey0(engine, ref subLayer);
            RequireWfp(subLayerResult == 0x80320007 || subLayerResult == FWP_E_NOT_FOUND ? 0 : subLayerResult, "FwpmSubLayerDeleteByKey0 " + subLayer);
        }
        finally
        {
            FwpmEngineClose0(engine);
        }
    }

    private static ulong AddNetworkBlock(IntPtr engine, Guid workerId, Guid layer, SecurityIdentifier sid, byte index)
    {
        string sddl = "O:LSD:(A;;CC;;;" + sid.Value + ")";
        IntPtr descriptor;
        uint descriptorSize;
        RequireWin32(ConvertStringSecurityDescriptorToSecurityDescriptorW(sddl, SDDL_REVISION_1, out descriptor, out descriptorSize), "ConvertStringSecurityDescriptorToSecurityDescriptorW");
        IntPtr blob = IntPtr.Zero;
        IntPtr condition = IntPtr.Zero;
        IntPtr weight = IntPtr.Zero;
        IntPtr displayName = IntPtr.Zero;
        try
        {
            blob = Marshal.AllocHGlobal(Marshal.SizeOf(typeof(FWP_BYTE_BLOB)));
            FWP_BYTE_BLOB descriptorBlob = new FWP_BYTE_BLOB();
            descriptorBlob.size = descriptorSize;
            descriptorBlob.data = descriptor;
            Marshal.StructureToPtr(descriptorBlob, blob, false);
            condition = Marshal.AllocHGlobal(Marshal.SizeOf(typeof(FWPM_FILTER_CONDITION0)));
            FWPM_FILTER_CONDITION0 value = new FWPM_FILTER_CONDITION0();
            value.fieldKey = AleUserId;
            value.matchType = FWP_MATCH_EQUAL;
            value.conditionValue.type = FWP_SECURITY_DESCRIPTOR_TYPE;
            value.conditionValue.value = blob;
            Marshal.StructureToPtr(value, condition, false);
            weight = Marshal.AllocHGlobal(8);
            Marshal.WriteInt64(weight, long.MaxValue);
            displayName = Marshal.StringToHGlobalUni("DGA deny worker network");
            FWPM_FILTER0 filter = new FWPM_FILTER0();
            filter.filterKey = WorkerObjectKey(workerId, index);
            filter.displayData.name = displayName;
            filter.flags = FWPM_FILTER_FLAG_PERSISTENT;
            filter.layerKey = layer;
            filter.subLayerKey = WorkerObjectKey(workerId, 0);
            filter.weight.type = FWP_UINT64;
            filter.weight.value = weight;
            filter.numFilterConditions = 1;
            filter.filterCondition = condition;
            filter.action.type = FWP_ACTION_BLOCK;
            filter.action.filterType = Guid.Empty;
            ulong id;
            RequireWfp(FwpmFilterAdd0(engine, ref filter, IntPtr.Zero, out id), "FwpmFilterAdd0 layer " + layer);
            return id;
        }
        finally
        {
            if (blob != IntPtr.Zero) Marshal.FreeHGlobal(blob);
            if (condition != IntPtr.Zero) Marshal.FreeHGlobal(condition);
            if (weight != IntPtr.Zero) Marshal.FreeHGlobal(weight);
            if (displayName != IntPtr.Zero) Marshal.FreeHGlobal(displayName);
            LocalFree(descriptor);
        }
    }

    private static void BlockNetwork(Guid workerId, SecurityIdentifier sid)
    {
        IntPtr engine = OpenNetworkSession();
        IntPtr displayName = IntPtr.Zero;
        try
        {
            displayName = Marshal.StringToHGlobalUni("DGA disposable worker " + workerId.ToString("N"));
            FWPM_SUBLAYER0 subLayer = new FWPM_SUBLAYER0();
            subLayer.subLayerKey = WorkerObjectKey(workerId, 0);
            subLayer.displayData.name = displayName;
            subLayer.flags = FWPM_SUBLAYER_FLAG_PERSISTENT;
            subLayer.weight = UInt16.MaxValue;
            RequireWfp(FwpmSubLayerAdd0(engine, ref subLayer, IntPtr.Zero), "FwpmSubLayerAdd0");
            AddNetworkBlock(engine, workerId, ConnectV4, sid, 1);
            AddNetworkBlock(engine, workerId, ConnectV6, sid, 2);
            AddNetworkBlock(engine, workerId, AcceptV4, sid, 3);
            AddNetworkBlock(engine, workerId, AcceptV6, sid, 4);
            Require(ActiveNetworkFilters(workerId).Length == 5, "WFP filters were not all installed before launch");
        }
        catch
        {
            try { RemoveNetworkFilters(workerId); } catch { }
            throw;
        }
        finally
        {
            if (displayName != IntPtr.Zero) Marshal.FreeHGlobal(displayName);
            FwpmEngineClose0(engine);
        }
        string prefix = FirewallPrefix(workerId);
        string source = "$ErrorActionPreference='Stop'; $ProgressPreference='SilentlyContinue'; $p=$env:DGA_RULE_PREFIX; $s=$env:DGA_USER_SDDL; New-NetFirewallRule -Name ($p+'-out') -DisplayName ($p+'-out') -Direction Outbound -Action Block -Enabled True -Profile Any -LocalUser $s | Out-Null; New-NetFirewallRule -Name ($p+'-in') -DisplayName ($p+'-in') -Direction Inbound -Action Block -Enabled True -Profile Any -LocalUser $s | Out-Null";
        try
        {
            RunFirewallCommand(EncodedPowerShell(source), prefix, "O:LSD:(A;;CC;;;" + sid.Value + ")");
        }
        catch
        {
            RemoveNetworkFilters(workerId);
            throw;
        }
    }

    private static string FirewallPrefix(Guid workerId)
    {
        return "DGA-" + workerId.ToString("N");
    }

    private static void RunFirewallCommand(string encodedCommand, string prefix, string sddl)
    {
        string systemRoot = System.Environment.GetEnvironmentVariable("SystemRoot");
        Require(!String.IsNullOrEmpty(systemRoot), "SystemRoot is required");
        ProcessStartInfo start = new ProcessStartInfo();
        start.FileName = Path.Combine(systemRoot, "System32\\WindowsPowerShell\\v1.0\\powershell.exe");
        start.UseShellExecute = false;
        start.CreateNoWindow = true;
        start.RedirectStandardOutput = true;
        start.RedirectStandardError = true;
        start.EnvironmentVariables["DGA_RULE_PREFIX"] = prefix;
        start.EnvironmentVariables["DGA_USER_SDDL"] = sddl;
        start.Arguments = "-NoLogo -NoProfile -NonInteractive -EncodedCommand " + encodedCommand;
        using (Process process = Process.Start(start))
        {
            string output = process.StandardOutput.ReadToEnd();
            string error = process.StandardError.ReadToEnd();
            process.WaitForExit();
            if (process.ExitCode != 0) throw new InvalidOperationException("Windows Firewall command failed: " + error + output);
        }
    }

    private static string EncodedPowerShell(string source)
    {
        return Convert.ToBase64String(Encoding.Unicode.GetBytes(source));
    }

    private static void RemoveNetwork(Guid workerId)
    {
        List<string> failures = new List<string>();
        try { RemoveNetworkFilters(workerId); } catch (Exception error) { failures.Add(error.Message); }
        string prefix = FirewallPrefix(workerId);
        string source = "$ErrorActionPreference='Stop'; $ProgressPreference='SilentlyContinue'; $p=$env:DGA_RULE_PREFIX; $rules=@(Get-NetFirewallRule -Name ($p+'-out'),($p+'-in') -ErrorAction SilentlyContinue | Where-Object { $null -ne $_ }); if ($rules.Count -gt 0) { $rules | Remove-NetFirewallRule -ErrorAction Stop }; exit 0";
        try { RunFirewallCommand(EncodedPowerShell(source), prefix, ""); } catch (Exception error) { failures.Add(error.Message); }
        if (failures.Count > 0) throw new InvalidOperationException(String.Join("; ", failures.ToArray()));
    }

    private static string QuoteArgument(string argument)
    {
        if (argument.Length > 0 && argument.IndexOfAny(new char[] { ' ', '\t', '\n', '\v', '"' }) < 0) return argument;
        StringBuilder result = new StringBuilder("\"");
        int slashes = 0;
        foreach (char character in argument)
        {
            if (character == '\\')
            {
                slashes++;
            }
            else if (character == '"')
            {
                result.Append('\\', slashes * 2 + 1);
                result.Append(character);
                slashes = 0;
            }
            else
            {
                result.Append('\\', slashes);
                slashes = 0;
                result.Append(character);
            }
        }
        result.Append('\\', slashes * 2);
        result.Append('"');
        return result.ToString();
    }

    private static string CommandLine(string executable, string[] arguments)
    {
        StringBuilder command = new StringBuilder(QuoteArgument(executable));
        foreach (string argument in arguments ?? new string[0]) command.Append(' ').Append(QuoteArgument(argument));
        return command.ToString();
    }

    private static IntPtr EnvironmentBlock(Dictionary<string, string> values, string userName, string root)
    {
        SortedDictionary<string, string> environment = new SortedDictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        foreach (KeyValuePair<string, string> pair in values ?? new Dictionary<string, string>()) environment[pair.Key] = pair.Value;
        string home = Path.Combine(root, "home");
        string temporary = Path.Combine(root, "tmp");
        environment["HOME"] = home;
        environment["USERPROFILE"] = home;
        environment["HOMEDRIVE"] = Path.GetPathRoot(home).TrimEnd('\\');
        environment["HOMEPATH"] = home.Substring(Path.GetPathRoot(home).Length).Insert(0, "\\");
        environment["APPDATA"] = Path.Combine(home, "AppData\\Roaming");
        environment["LOCALAPPDATA"] = Path.Combine(home, "AppData\\Local");
        environment["TEMP"] = temporary;
        environment["TMP"] = temporary;
        environment["USERNAME"] = userName;
        environment["USERDOMAIN"] = Environment.MachineName;
        environment["DSH_HOME"] = Path.Combine(home, ".dsh");
        StringBuilder block = new StringBuilder();
        foreach (KeyValuePair<string, string> pair in environment)
        {
            Require(pair.Key.IndexOfAny(new char[] { '=', '\0' }) < 0 && pair.Value.IndexOf('\0') < 0, "Invalid environment entry");
            block.Append(pair.Key).Append('=').Append(pair.Value).Append('\0');
        }
        block.Append('\0');
        byte[] bytes = Encoding.Unicode.GetBytes(block.ToString());
        IntPtr result = Marshal.AllocHGlobal(bytes.Length);
        Marshal.Copy(bytes, 0, result, bytes.Length);
        return result;
    }

    private static FileStream OpenStandardStream(string path, FileMode mode, FileAccess access)
    {
        FileStream stream = new FileStream(Path.GetFullPath(path), mode, access, FileShare.ReadWrite, 4096, FileOptions.SequentialScan);
        RequireWin32(SetHandleInformation(stream.SafeFileHandle.DangerousGetHandle(), HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT), "SetHandleInformation");
        return stream;
    }

    public static int Main(string[] args)
    {
        if (args.Length < 2)
        {
            Console.Error.WriteLine("Usage: run|stop|dispose|query <request-or-state> [response]");
            return 2;
        }
        string operation = args[0];
        string responsePath = args.Length > 2 ? args[2] : null;
        try
        {
            if (operation == "run") return Run(args[1], responsePath);
            if (operation == "stop") return Stop(args[1], responsePath);
            if (operation == "dispose") return Dispose(args[1], responsePath);
            if (operation == "query") return Query(args[1], responsePath, args.Length > 3 && args[3] == "helper-stopped");
            throw new InvalidOperationException("Unknown operation");
        }
        catch (Exception error)
        {
            if (responsePath != null) WriteJson(responsePath, new WorkerState { State = "failed", Error = error.GetType().Name + ": " + error.Message });
            Console.Error.WriteLine(error.GetType().Name + ": " + error.Message);
            return 1;
        }
    }

    private static int Run(string requestPath, string responsePath)
    {
        RunRequest request = ReadJson<RunRequest>(requestPath);
        RequireJsonPath(request.StatePath);
        RequireJsonPath(responsePath);
        Guid workerGuid = Guid.Parse(request.WorkerId);
        string workerId = workerGuid.ToString("D");
        string root = Path.GetFullPath(request.Root);
        string workingDirectory = Path.GetFullPath(request.WorkingDirectory);
        Require(Path.IsPathRooted(root) && Path.IsPathRooted(workingDirectory), "Worker paths must be absolute");
        Require(request.TimeoutMs > 0 && request.TimeoutMs <= 86405000, "A bounded worker timeout is required");
        Require(IsInside(root, workingDirectory), "Working directory must be inside worker root");
        Require(!Path.GetFullPath(root).Equals(Path.GetPathRoot(root), StringComparison.OrdinalIgnoreCase), "Worker root cannot be a drive root");
        Require(root.Length <= 200 && workingDirectory.Length <= 220, "Worker path exceeds the verified native limit");
        Require(Path.GetDirectoryName(request.StatePath).Length <= 160, "Native state directory exceeds the verified limit");
        foreach (string protectedPath in request.ProtectedPaths ?? new string[0])
        {
            string full = Path.GetFullPath(protectedPath);
            Require(full.Length <= 240, "Protected path exceeds the verified native limit");
            Require(!IsInside(full, root) && !IsInside(root, full), "Protected and worker paths overlap");
        }
        string userName = WorkerUserName(workerGuid);
        string password = null;
        SecurityIdentifier sid = null;
        IntPtr job = IntPtr.Zero;
        IntPtr process = IntPtr.Zero;
        IntPtr thread = IntPtr.Zero;
        IntPtr environment = IntPtr.Zero;
        FileStream standardInput = null;
        FileStream standardOutput = null;
        FileStream standardError = null;
        List<string> deniedPaths = new List<string>();
        bool assignedToJob = false;
        int returnCode = 1;
        WorkerState state = new WorkerState();
        state.WorkerId = workerId;
        state.Root = root;
        state.ProtectedPaths = request.ProtectedPaths ?? new string[0];
        state.JobName = "Local\\DGA-" + workerGuid.ToString("N");
        state.UserName = userName;
        state.Executable = Path.GetFullPath(request.Executable);
        state.State = "preparing";
        state.NetworkPolicy = "deny";
        state.NetworkRuleNames = NetworkNames(workerGuid);
        state.IsolationRevision = "windows-user-wfp-firewall-job-v2";
        WriteJson(request.StatePath, state);
        try
        {
            userName = CreateUser(userName, out password);
            sid = UserSid(userName);
            state.UserSid = sid.Value;
            WriteJson(request.StatePath, state);
            PreparePrivateDirectory(root, sid);
            PreparePrivateDirectory(Path.Combine(root, "home"), sid);
            PreparePrivateDirectory(Path.Combine(root, "tmp"), sid);
            PreparePrivateDirectory(Path.Combine(root, "logs"), sid);
            foreach (string protectedPath in state.ProtectedPaths)
            {
                AddDeny(protectedPath, sid);
                deniedPaths.Add(Path.GetFullPath(protectedPath));
            }
            job = CreateJob(state.JobName);
            BlockNetwork(workerGuid, sid);
            state.NetworkRuleNames = NetworkNames(workerGuid);
            WriteJson(request.StatePath, state);
            environment = EnvironmentBlock(request.Environment, userName, root);
            standardInput = OpenStandardStream(request.StdinPath, FileMode.Open, FileAccess.Read);
            standardOutput = OpenStandardStream(request.StdoutPath, FileMode.Create, FileAccess.Write);
            standardError = OpenStandardStream(request.StderrPath, FileMode.Create, FileAccess.Write);
            STARTUPINFO startup = new STARTUPINFO();
            startup.cb = Marshal.SizeOf(typeof(STARTUPINFO));
            startup.dwFlags = STARTF_USESTDHANDLES;
            startup.hStdInput = standardInput.SafeFileHandle.DangerousGetHandle();
            startup.hStdOutput = standardOutput.SafeFileHandle.DangerousGetHandle();
            startup.hStdError = standardError.SafeFileHandle.DangerousGetHandle();
            PROCESS_INFORMATION processInformation;
            bool created = CreateProcessWithLogonW(userName, ".", password, LOGON_WITHOUT_PROFILE, Path.GetFullPath(request.Executable), new StringBuilder(CommandLine(request.Executable, request.Arguments)), CREATE_SUSPENDED | CREATE_NEW_PROCESS_GROUP | CREATE_UNICODE_ENVIRONMENT, environment, workingDirectory, ref startup, out processInformation);
            RequireWin32(created, "CreateProcessWithLogonW");
            process = processInformation.hProcess;
            thread = processInformation.hThread;
            state.ProcessId = processInformation.dwProcessId;
            long creationTime;
            long exitTime;
            long kernelTime;
            long userTime;
            RequireWin32(GetProcessTimes(process, out creationTime, out exitTime, out kernelTime, out userTime), "GetProcessTimes");
            state.ProcessStartTicks = DateTime.FromFileTimeUtc(creationTime).Ticks;
            WriteJson(request.StatePath, state);
            RequireWin32(AssignProcessToJobObject(job, process), "AssignProcessToJobObject");
            assignedToJob = true;
            state.StartedAt = DateTime.UtcNow.ToString("o");
            state.State = "running";
            WriteJson(request.StatePath, state);
            Require(ResumeThread(thread) != UInt32.MaxValue, "ResumeThread failed with Win32 error " + Marshal.GetLastWin32Error());
            CloseHandle(thread);
            thread = IntPtr.Zero;
            uint waitResult = WaitForSingleObject(process, request.TimeoutMs);
            if (waitResult == 258)
            {
                state.StopReason = "deadline";
                RequireWin32(TerminateJobObject(job, 1), "TerminateJobObject deadline");
                Require(WaitForJobEmpty(job, 10000), "Deadline did not stop the worker tree");
                Require(WaitForSingleObject(process, 10000) == WAIT_OBJECT_0, "Worker process did not exit at deadline");
            }
            else
            {
                Require(waitResult == WAIT_OBJECT_0, "Process wait failed");
            }
            int exitCode;
            RequireWin32(GetExitCodeProcess(process, out exitCode), "GetExitCodeProcess");
            state.ExitCode = exitCode;
            int[] descendants = JobProcessIds(job);
            state.DescendantsAtExit = descendants;
            if (descendants.Length > 0)
            {
                state.StopReason = "background-descendants";
                RequireWin32(TerminateJobObject(job, 1), "TerminateJobObject descendants");
            }
            state.TreeStopped = WaitForJobEmpty(job, 10000);
            state.RemainingProcessIds = JobProcessIds(job);
            state.State = state.TreeStopped ? "stopped" : "reconcile";
            state.EndedAt = DateTime.UtcNow.ToString("o");
            returnCode = state.TreeStopped ? 0 : 1;
        }
        catch (Exception error)
        {
            state.Error = error.GetType().Name + ": " + error.Message;
            state.State = "reconcile";
            try
            {
                if (process != IntPtr.Zero && !assignedToJob)
                {
                    RequireWin32(TerminateProcess(process, 1), "TerminateProcess unassigned process");
                    Require(WaitForSingleObject(process, 10000) == WAIT_OBJECT_0, "Unassigned process did not stop");
                }
                if (job != IntPtr.Zero)
                {
                    RequireWin32(TerminateJobObject(job, 1), "TerminateJobObject after failure");
                    state.TreeStopped = WaitForJobEmpty(job, 10000);
                    state.RemainingProcessIds = JobProcessIds(job);
                }
                else
                {
                    state.TreeStopped = process == IntPtr.Zero || WaitForSingleObject(process, 0) == WAIT_OBJECT_0;
                    state.RemainingProcessIds = state.TreeStopped ? new int[0] : new int[] { state.ProcessId };
                }
                if (state.TreeStopped) state.State = "failed";
            }
            catch (Exception stopError)
            {
                state.TreeStopped = false;
                state.Error += "; stop failed: " + stopError.GetType().Name + ": " + stopError.Message;
            }
            state.EndedAt = DateTime.UtcNow.ToString("o");
            returnCode = 1;
        }
        finally
        {
            if (thread != IntPtr.Zero) CloseHandle(thread);
            if (process != IntPtr.Zero) CloseHandle(process);
            if (standardInput != null) standardInput.Dispose();
            if (standardOutput != null) standardOutput.Dispose();
            if (standardError != null) standardError.Dispose();
            if (environment != IntPtr.Zero) Marshal.FreeHGlobal(environment);
            if (job != IntPtr.Zero) CloseHandle(job);
            List<string> cleanupErrors = new List<string>();
            if (state.TreeStopped && state.State != "running")
            {
                if (state.NetworkRuleNames != null)
                {
                    try { RemoveNetwork(workerGuid); } catch (Exception error) { cleanupErrors.Add(error.Message); }
                }
                if (sid != null)
                {
                    foreach (string path in deniedPaths)
                    {
                        try { RemoveDeny(path, sid); } catch (Exception error) { cleanupErrors.Add(error.Message); }
                    }
                }
                if (userName != null)
                {
                    int result = NetUserDel(null, userName);
                    if (result != 0 && result != 2221) cleanupErrors.Add("NetUserDel: " + result);
                }
            }
            if (state.NetworkRuleNames != null)
            {
                try { state.ActiveNetworkFilters = ActiveNetworkFilters(workerGuid); }
                catch (Exception error) { cleanupErrors.Add(error.Message); }
            }
            if (cleanupErrors.Count > 0)
            {
                state.State = "reconcile";
                state.Error = String.IsNullOrEmpty(state.Error) ? String.Join("; ", cleanupErrors.ToArray()) : state.Error + "; " + String.Join("; ", cleanupErrors.ToArray());
                returnCode = 1;
            }
            state.EndedAt = DateTime.UtcNow.ToString("o");
            WriteJson(request.StatePath, state);
            WriteJson(responsePath, state);
            Console.WriteLine(Json().Serialize(state));
            password = null;
        }
        return returnCode;
    }

    private static int Stop(string statePath, string responsePath)
    {
        RequireJsonPath(statePath);
        RequireJsonPath(responsePath);
        WorkerState state = ReadJson<WorkerState>(statePath);
        IntPtr job = OpenJobObject(JOB_OBJECT_QUERY | JOB_OBJECT_TERMINATE, false, state.JobName);
        if (job == IntPtr.Zero && Marshal.GetLastWin32Error() == 2)
        {
            int queryResult = Query(statePath, responsePath, false);
            WorkerState stopped = ReadJson<WorkerState>(responsePath);
            if (stopped.TreeStopped)
            {
                stopped.StopReason = "controller-request";
                WriteJson(statePath, stopped);
                WriteJson(responsePath, stopped);
                return 0;
            }
            return queryResult;
        }
        RequireWin32(job != IntPtr.Zero, "OpenJobObject");
        try
        {
            int[] before = JobProcessIds(job);
            RequireWin32(TerminateJobObject(job, 1), "TerminateJobObject");
            bool stopped = WaitForJobEmpty(job, 10000);
            WorkerState evidence = new WorkerState();
            evidence.WorkerId = state.WorkerId;
            evidence.JobName = state.JobName;
            evidence.ProcessId = state.ProcessId;
            evidence.StartedAt = state.StartedAt;
            evidence.Executable = state.Executable;
            evidence.ProcessStartTicks = state.ProcessStartTicks;
            evidence.DescendantsAtExit = before;
            evidence.RemainingProcessIds = JobProcessIds(job);
            evidence.TreeStopped = stopped;
            evidence.State = stopped ? "stopped" : "reconcile";
            evidence.StopReason = "controller-request";
            evidence.EndedAt = DateTime.UtcNow.ToString("o");
            evidence.IsolationRevision = state.IsolationRevision;
            WriteJson(responsePath, evidence);
            Console.WriteLine(Json().Serialize(evidence));
            return stopped ? 0 : 1;
        }
        finally
        {
            CloseHandle(job);
        }
    }

    private static int Query(string statePath, string responsePath, bool helperStopped)
    {
        RequireJsonPath(statePath);
        RequireJsonPath(responsePath);
        WorkerState state = ReadJson<WorkerState>(statePath);
        IntPtr job = OpenJobObject(JOB_OBJECT_QUERY, false, state.JobName);
        if (job == IntPtr.Zero)
        {
            RequireWin32(Marshal.GetLastWin32Error() == 2, "OpenJobObject query");
            if (state.State == "preparing" && !helperStopped)
            {
                state.TreeStopped = false;
                state.Error = "Worker is still preparing; stopped evidence is not available";
            }
            else
            {
                state.TreeStopped = !String.IsNullOrEmpty(state.StartedAt) || StopUnassignedProcess(state);
                state.RemainingProcessIds = state.TreeStopped || state.ProcessId == 0 ? new int[0] : new int[] { state.ProcessId };
                if (state.TreeStopped && (state.State == "running" || state.State == "preparing")) state.State = "stopped";
            }
        }
        else
        {
            try
            {
                state.RemainingProcessIds = JobProcessIds(job);
                state.TreeStopped = state.RemainingProcessIds.Length == 0;
                if (!state.TreeStopped) state.State = "reconcile";
            }
            finally
            {
                CloseHandle(job);
            }
        }
        state.ActiveNetworkFilters = ActiveNetworkFilters(Guid.Parse(state.WorkerId));
        if (state.TreeStopped && (state.State == "running" || (state.State == "preparing" && helperStopped))) WriteJson(statePath, state);
        WriteJson(responsePath, state);
        Console.WriteLine(Json().Serialize(state));
        return state.TreeStopped && state.ActiveNetworkFilters.Length == 0 ? 0 : 1;
    }

    private static int Dispose(string statePath, string responsePath)
    {
        RequireJsonPath(statePath);
        RequireJsonPath(responsePath);
        WorkerState state = ReadJson<WorkerState>(statePath);
        Require(state.TreeStopped, "Worker process tree must be stopped before disposal");
        SecurityIdentifier sid = String.IsNullOrEmpty(state.UserSid) ? null : new SecurityIdentifier(state.UserSid);
        List<string> failures = new List<string>();
        try { RemoveNetwork(Guid.Parse(state.WorkerId)); } catch (Exception error) { failures.Add(error.Message); }
        if (sid != null)
        {
            foreach (string path in state.ProtectedPaths ?? new string[0])
            {
                try { RemoveDeny(path, sid); } catch (Exception error) { failures.Add(error.Message); }
            }
        }
        if (!String.IsNullOrEmpty(state.UserName))
        {
            int result = NetUserDel(null, state.UserName);
            if (result != 0 && result != 2221) failures.Add("NetUserDel: " + result);
        }
        try { state.ActiveNetworkFilters = ActiveNetworkFilters(Guid.Parse(state.WorkerId)); }
        catch (Exception error) { failures.Add(error.Message); }
        if (state.ActiveNetworkFilters == null || state.ActiveNetworkFilters.Length > 0) failures.Add("WFP filters or sublayer remain active");
        state.State = failures.Count == 0 ? "disposed" : "reconcile";
        state.Error = failures.Count == 0 ? null : String.Join("; ", failures.ToArray());
        WriteJson(responsePath, state);
        Console.WriteLine(Json().Serialize(state));
        return failures.Count == 0 ? 0 : 1;
    }
}
