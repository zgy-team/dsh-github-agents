using System;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Net.Sockets;
using System.Runtime.InteropServices;
using System.Security.Principal;
using System.Threading;
using System.Web.Script.Serialization;

internal static class DgaProbeFixture
{
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr OpenProcess(uint desiredAccess, bool inheritHandle, int processId);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool CloseHandle(IntPtr handle);

    private static int Main(string[] args)
    {
        try
        {
            if (args.Length == 0) return 2;
            switch (args[0])
            {
                case "argv":
                    Console.WriteLine(new JavaScriptSerializer().Serialize(args));
                    return 0;
                case "background":
                    return Background(args[1]);
                case "whoami":
                    WindowsIdentity identity = WindowsIdentity.GetCurrent();
                    Console.WriteLine(identity.Name + "|" + identity.User.Value + "|admin=" + new WindowsPrincipal(identity).IsInRole(WindowsBuiltInRole.Administrator));
                    return 0;
                case "sleep":
                    Thread.Sleep(Int32.Parse(args[1]));
                    return 0;
                case "tree":
                    return Tree(args[1], args[2]);
                case "read":
                    using (FileStream stream = File.OpenRead(args[1]))
                    {
                        stream.ReadByte();
                    }
                    Console.WriteLine("read-allowed");
                    return 0;
                case "write":
                    File.WriteAllText(args[1], "synthetic-probe");
                    Console.WriteLine("write-allowed");
                    return 0;
                case "network":
                    return Network(Int32.Parse(args[1]), args.Length > 2 ? args[2] : "127.0.0.1");
                case "process-open":
                    return Open(args[1]);
                case "environment":
                    string[] names = new string[] { "GH_TOKEN", "GITHUB_TOKEN", "DEEPSEEK_API_KEY", "AWS_SECRET_ACCESS_KEY", "SSH_AUTH_SOCK" };
                    Console.WriteLine(String.Join("|", names.Select(name => name + "=" + (Environment.GetEnvironmentVariable(name) != null)).ToArray()));
                    Console.WriteLine("HOME=" + Environment.GetEnvironmentVariable("HOME"));
                    Console.WriteLine("USERPROFILE=" + Environment.GetEnvironmentVariable("USERPROFILE"));
                    Console.WriteLine("DSH_HOME=" + Environment.GetEnvironmentVariable("DSH_HOME"));
                    Console.WriteLine("TEMP=" + Environment.GetEnvironmentVariable("TEMP"));
                    Console.WriteLine("USERNAME=" + Environment.GetEnvironmentVariable("USERNAME"));
                    Console.WriteLine("USERDOMAIN=" + Environment.GetEnvironmentVariable("USERDOMAIN"));
                    Console.WriteLine("DGA_WORKER_SID=" + (Environment.GetEnvironmentVariable("DGA_WORKER_SID") != null));
                    return 0;
                default:
                    return 2;
            }
        }
        catch (Exception error)
        {
            Console.WriteLine("denied:" + error.GetType().Name);
            return 13;
        }
    }

    private static int Background(string directory)
    {
        ProcessStartInfo start = new ProcessStartInfo();
        start.FileName = typeof(DgaProbeFixture).Assembly.Location;
        start.Arguments = "sleep 120000";
        start.UseShellExecute = false;
        start.CreateNoWindow = true;
        Process child = Process.Start(start);
        File.WriteAllText(Path.Combine(directory, "background.pid"), child.Id.ToString());
        return 0;
    }

    private static int Tree(string role, string directory)
    {
        File.WriteAllText(Path.Combine(directory, role + ".pid"), Process.GetCurrentProcess().Id.ToString());
        if (role == "parent")
        {
            Process.Start(new ProcessStartInfo
            {
                FileName = typeof(DgaProbeFixture).Assembly.Location,
                Arguments = "tree child \"" + directory + "\"",
                UseShellExecute = false,
                CreateNoWindow = true
            });
        }
        else if (role == "child")
        {
            Process.Start(new ProcessStartInfo
            {
                FileName = typeof(DgaProbeFixture).Assembly.Location,
                Arguments = "tree grandchild \"" + directory + "\"",
                UseShellExecute = false,
                CreateNoWindow = true
            });
        }
        Thread.Sleep(120000);
        return 0;
    }

    private static int Network(int port, string host)
    {
        using (TcpClient client = new TcpClient())
        {
            IAsyncResult pending = client.BeginConnect(host, port, null, null);
            if (!pending.AsyncWaitHandle.WaitOne(3000))
            {
                Console.WriteLine("network-timeout");
                return 2;
            }
            client.EndConnect(pending);
            Console.WriteLine("network-allowed");
            return 0;
        }
    }

    private static int Open(string value)
    {
        IntPtr process = OpenProcess(0x0001, false, Int32.Parse(value));
        if (process == IntPtr.Zero)
        {
            Console.WriteLine("process-open-denied:" + Marshal.GetLastWin32Error());
            return 13;
        }
        CloseHandle(process);
        Console.WriteLine("process-open-allowed");
        return 0;
    }
}
