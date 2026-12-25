using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Net;
using System.Text;
using System.Threading;

namespace BadmintonHud
{
    /// <summary>
    /// Gives the editor page its files and runs its models on the NPU. Only this PC can reach it (localhost).
    /// The port stays the same because the browser keeps the saved projects per address.
    /// </summary>
    sealed class Server
    {
        readonly string root, address;
        readonly Npu npu;
        /// <summary>Makes memory that the page can use too: size, number -> address, zero if that is not possible.</summary>
        public Func<string, int, int, IntPtr> ShareMemory;
        readonly Action<string> log;
        readonly HttpListener listener = new HttpListener();

        static readonly Dictionary<string, string> Types = new Dictionary<string, string>
        {
            { ".html", "text/html; charset=utf-8" }, { ".js", "text/javascript" }, { ".mjs", "text/javascript" }, { ".css", "text/css" },
            { ".wasm", "application/wasm" }, { ".svg", "image/svg+xml" }, { ".json", "application/json" }, { ".txt", "text/plain; charset=utf-8" },
        };

        public string Address { get { return address + "/"; } }

        public Server(string root, int port, Npu npu, Action<string> log)
        {
            this.root = Path.GetFullPath(root).TrimEnd('\\') + "\\";
            this.npu = npu;
            this.log = log;
            address = "http://localhost:" + port;
            listener.Prefixes.Add(address + "/");
        }

        public void Start()
        {
            listener.Start();
            Thread t = new Thread(Listen);
            t.IsBackground = true;
            t.Start();
        }

        void Listen()
        {
            while (true)
            {
                HttpListenerContext c = listener.GetContext();
                ThreadPool.QueueUserWorkItem(delegate { Answer(c); });
            }
        }

        void Answer(HttpListenerContext c)
        {
            try
            {
                string path = c.Request.Url.AbsolutePath;
                WebHeaderCollection h = c.Response.Headers;
                // these two switch on multi-threaded WebAssembly
                h["Cross-Origin-Opener-Policy"] = "same-origin";
                h["Cross-Origin-Embedder-Policy"] = "require-corp";
                if (path.StartsWith("/npu/")) AnswerNpu(c, path.Substring(5));
                else SendFile(c, Uri.UnescapeDataString(path));
            }
            catch (Exception e)
            {
                // the page went away in the middle of an answer: nothing to do
                if (!(e is HttpListenerException)) log(c.Request.Url.AbsolutePath + ": " + e.Message);
            }
            finally
            {
                try { c.Response.Close(); } catch (Exception) { }
            }
        }

        void SendFile(HttpListenerContext c, string path)
        {
            string file = Path.GetFullPath(root + path.TrimStart('/').Replace('/', '\\'));
            if (file == root) file += "index.html";
            if (!file.StartsWith(root, StringComparison.OrdinalIgnoreCase) || !File.Exists(file))
            {
                c.Response.StatusCode = 404;
                return;
            }
            string type;
            c.Response.ContentType = Types.TryGetValue(Path.GetExtension(file).ToLowerInvariant(), out type) ? type : "application/octet-stream";
            // after an update the page must not mix old and new files
            c.Response.Headers["Cache-Control"] = "no-cache";
            using (FileStream f = new FileStream(file, FileMode.Open, FileAccess.Read, FileShare.Read, 1 << 20))
            {
                c.Response.ContentLength64 = f.Length;
                if (c.Request.HttpMethod != "HEAD") f.CopyTo(c.Response.OutputStream, 1 << 20);
            }
        }

        void AnswerNpu(HttpListenerContext c, string what)
        {
            // other pages open in a browser on this PC must not use it
            string origin = c.Request.Headers["Origin"];
            if (origin != null && origin != address)
            {
                c.Response.StatusCode = 403;
                return;
            }
            try
            {
                string model = c.Request.QueryString["model"] ?? "";
                if (what == "info")
                {
                    npu.Start();
                    Json(c, "{\"device\":" + Quote(npu.Device) + ",\"error\":" + Quote(npu.Error) + "}");
                }
                else if (what == "load" && c.Request.HttpMethod == "POST")
                {
                    NpuModel m = npu.Load(model);
                    int memory = ShareMemory == null ? 0 : m.Share(delegate(int size, int id) { return ShareMemory(model, size, id); });
                    Json(c, "{\"inputs\":" + m.Inputs + ",\"outputs\":" + m.Outputs + ",\"memory\":" + memory + ",\"part\":" + m.Part + "}");
                }
                else if (what == "run" && c.Request.HttpMethod == "POST")
                {
                    NpuModel m = npu.Load(model);
                    float scale = float.Parse(c.Request.QueryString["scale"] ?? "1", CultureInfo.InvariantCulture);
                    string memory = c.Request.QueryString["memory"];
                    if (memory != null)
                    {
                        m.Run(int.Parse(memory), int.Parse(c.Request.QueryString["part"]), scale);
                        return;
                    }
                    Send(c, "application/octet-stream", m.Run(delegate(byte[] input)
                    {
                        if (c.Request.ContentLength64 != input.Length) throw new Exception(model + ": " + c.Request.ContentLength64 + " bytes instead of " + input.Length);
                        for (int n = 0, k; n < input.Length; n += k)
                            if ((k = c.Request.InputStream.Read(input, n, input.Length - n)) <= 0) throw new Exception("the request was cut off");
                    }, scale));
                }
                else c.Response.StatusCode = 404;
            }
            catch (HttpListenerException) { throw; }
            catch (Exception e)
            {
                log("NPU " + what + ": " + e.Message);
                c.Response.StatusCode = 500;
                Send(c, "text/plain; charset=utf-8", Encoding.UTF8.GetBytes(e.Message));
            }
        }

        static void Send(HttpListenerContext c, string type, byte[] data)
        {
            c.Response.ContentType = type;
            c.Response.ContentLength64 = data.Length;
            c.Response.OutputStream.Write(data, 0, data.Length);
        }

        static void Json(HttpListenerContext c, string text)
        {
            Send(c, "application/json", Encoding.UTF8.GetBytes(text));
        }

        static string Quote(string s)
        {
            if (s == null) return "null";
            StringBuilder b = new StringBuilder("\"");
            foreach (char ch in s)
                if (ch == '"' || ch == '\\') b.Append('\\').Append(ch);
                else if (ch < ' ') b.Append("\\u").Append(((int)ch).ToString("x4"));
                else b.Append(ch);
            return b.Append('"').ToString();
        }
    }
}
