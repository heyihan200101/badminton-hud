using System;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Net;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows.Forms;

[assembly: AssemblyTitle("Badminton HUD")]
[assembly: AssemblyProduct("Badminton HUD")]
[assembly: AssemblyVersion("1.1.0.0")]

namespace BadmintonHud
{
    /// <summary>
    /// The editor as a program: a small web server for the page, a window that shows it, and the NPU.
    ///   --check      measure the NPU, write the result to a file and show it
    ///   --serve      only the server, no window
    ///   --test-cpu   pretend that the CPU is the NPU (to try the program on a PC without one)
    ///   --runtime=   other folder with onnxruntime.dll
    /// </summary>
    static class Program
    {
        const int Port = 47815;
        const string Name = "Badminton HUD";
        static readonly string Here = AppDomain.CurrentDomain.BaseDirectory;
        /// <summary>window settings, saved projects, models prepared for the NPU, log</summary>
        static readonly string Data = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "BadmintonHUD");
        static readonly object LogGate = new object();

        [STAThread]
        static int Main(string[] args)
        {
            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);
            Directory.CreateDirectory(Data);
            string runtime = Path.Combine(Here, "runtime");
            bool testCpu = false, serve = false, check = false;
            foreach (string a in args)
            {
                if (a == "--test-cpu") testCpu = true;
                else if (a == "--serve") serve = true;
                else if (a == "--check") check = true;
                else if (a.StartsWith("--runtime=")) runtime = a.Substring(10);
            }
            string app = Path.Combine(Here, "app");
            try
            {
                Npu npu = new Npu(runtime, Path.Combine(app, "models"), Path.Combine(Data, "npu"), testCpu, Log);
                if (check) return Check(npu);
                bool first;
                using (Mutex one = new Mutex(true, "BadmintonHUD-" + Port, out first))
                {
                    if (!first)
                    {
                        ShowRunning();
                        return 0;
                    }
                    File.WriteAllText(Path.Combine(Data, "log.txt"), "");
                    Log(Name + " on " + Environment.OSVersion + ", " + Architecture());
                    Server server = new Server(app, Port, npu, Log);
                    try
                    {
                        server.Start();
                    }
                    catch (HttpListenerException e)
                    {
                        throw new Exception(Text("另一个程序占用了端口 ", "다른 프로그램이 포트를 사용 중입니다: ", "Another program is using port ") + Port + "\n" + e.Message);
                    }
                    ThreadPool.QueueUserWorkItem(delegate { npu.Start(); });
                    if (serve)
                    {
                        Log("serving " + server.Address);
                        Thread.Sleep(Timeout.Infinite);
                    }
                    Window window = new Window(Name, server.Address, Path.Combine(Data, "browser"), Log);
                    server.ShareMemory = window.ShareMemory;
                    Application.Run(window);
                }
                return 0;
            }
            catch (Exception e)
            {
                Log(e.ToString());
                MessageBox.Show(e.Message, Name, MessageBoxButtons.OK, MessageBoxIcon.Error);
                return 1;
            }
        }

        public static string Text(string zh, string ko, string en)
        {
            string l = CultureInfo.CurrentUICulture.TwoLetterISOLanguageName;
            return l == "zh" ? zh : l == "ko" ? ko : en;
        }

        static void Log(string text)
        {
            lock (LogGate)
                try { File.AppendAllText(Path.Combine(Data, "log.txt"), DateTime.Now.ToString("HH:mm:ss ") + text + "\r\n"); } catch (IOException) { }
        }

        [DllImport("user32", CharSet = CharSet.Unicode)]
        static extern IntPtr FindWindow(string cls, string title);
        [DllImport("user32")]
        static extern bool ShowWindow(IntPtr window, int how);
        [DllImport("user32")]
        static extern bool IsIconic(IntPtr window);
        [DllImport("user32")]
        static extern bool SetForegroundWindow(IntPtr window);
        [DllImport("kernel32")]
        static extern IntPtr GetCurrentProcess();
        [DllImport("kernel32")]
        static extern bool IsWow64Process2(IntPtr process, out ushort processMachine, out ushort nativeMachine);

        static void ShowRunning()
        {
            IntPtr w = FindWindow(null, Name);
            if (w == IntPtr.Zero) return;
            if (IsIconic(w)) ShowWindow(w, 9);
            SetForegroundWindow(w);
        }

        static string Architecture()
        {
            ushort p, n;
            IsWow64Process2(GetCurrentProcess(), out p, out n);
            return "PC " + (n == 0xAA64 ? "ARM64" : n == 0x8664 ? "x64" : n.ToString("x4")) + ", program " + RuntimeInformation.ProcessArchitecture + ", .NET " + Environment.Version;
        }

        /// <summary>How fast the NPU is, and whether it computes the same as the CPU.</summary>
        static int Check(Npu npu)
        {
            StringBuilder s = new StringBuilder();
            s.AppendLine(Name + "  " + DateTime.Now.ToString("yyyy-MM-dd HH:mm") + "  " + Environment.OSVersion + "  " + Architecture());
            npu.Start();
            s.AppendLine("ONNX Runtime " + npu.Version + "  NPU: " + (npu.Device ?? npu.Error));
            bool good = npu.Device != null;
            if (good)
                foreach (string name in new[] { "tracknet", "yolox_m", "yolox_x" })
                    try
                    {
                        NpuModel m = npu.Load(name);
                        float scale = name == "tracknet" ? 255 : 1;
                        byte[] input = Picture(m.Inputs);
                        Action<byte[]> read = delegate(byte[] to) { input.CopyTo(to, 0); };
                        byte[] a = m.Run(read, scale);
                        double[] ms = new double[30];
                        for (int i = 0; i < ms.Length; i++)
                        {
                            Stopwatch w = Stopwatch.StartNew();
                            m.Run(read, scale);
                            ms[i] = w.Elapsed.TotalMilliseconds;
                        }
                        Array.Sort(ms);
                        s.AppendLine();
                        s.AppendLine(name + ": ready after " + m.Seconds.ToString("0.0") + " s" + (m.FromCache ? " (kept from last time)" : "") + ", " + (m.AllOnNpu ? "all on the NPU" : "PARTLY ON THE CPU"));
                        s.AppendLine("  one run " + ms[15].ToString("0.0") + " ms (slowest " + ms[29].ToString("0.0") + ")");
                        NpuModel cpu = npu.OpenOnCpu(name);
                        Stopwatch t = Stopwatch.StartNew();
                        byte[] b = cpu.Run(read, scale);
                        s.AppendLine("  CPU " + t.Elapsed.TotalMilliseconds.ToString("0") + " ms; largest difference " + Difference(a, b));
                        cpu.Close();
                    }
                    catch (Exception e)
                    {
                        good = false;
                        s.AppendLine(name + ": " + e.Message);
                    }
            string file = Path.Combine(Data, "check.txt");
            File.WriteAllText(file, s.ToString(), new UTF8Encoding(true));
            MessageBox.Show(s + "\n" + file, Name, MessageBoxButtons.OK, good ? MessageBoxIcon.Information : MessageBoxIcon.Warning);
            return good ? 0 : 1;
        }

        /// <summary>Something with light, dark, edges and spots in it.</summary>
        static byte[] Picture(int n)
        {
            byte[] p = new byte[n];
            Random r = new Random(7);
            int plane = 640;
            for (int i = 0; i < n; i++)
            {
                int x = i % plane, y = i / plane % plane;
                double v = 110 + 70 * Math.Sin(x / 37.0) * Math.Cos(y / 53.0) + (x / 80 + y / 60) % 2 * 40 + r.Next(-6, 7);
                p[i] = (byte)Math.Max(0, Math.Min(255, v));
            }
            return p;
        }

        static string Difference(byte[] a, byte[] b)
        {
            double d = 0, top = 0;
            for (int i = 0; i < a.Length; i += 4)
            {
                float x = BitConverter.ToSingle(a, i), y = BitConverter.ToSingle(b, i);
                d = Math.Max(d, Math.Abs(x - y));
                top = Math.Max(top, Math.Abs(y));
            }
            return d.ToString("0.0000", CultureInfo.InvariantCulture) + " (largest value " + top.ToString("0.00", CultureInfo.InvariantCulture) + ")";
        }
    }
}
