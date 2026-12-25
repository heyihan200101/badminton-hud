using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;

namespace BadmintonHud
{
    /// <summary>
    /// ONNX Runtime through its C interface (a table of functions, see onnxruntime_c_api.h). New versions only add
    /// functions at the end of the table, so the numbers below stay right.
    /// </summary>
    sealed class Ort
    {
        const uint ApiVersion = 24;
        const uint LoadWithAlteredSearchPath = 8;

        [DllImport("kernel32", CharSet = CharSet.Unicode, SetLastError = true)]
        static extern IntPtr LoadLibraryEx(string path, IntPtr file, uint flags);
        [DllImport("kernel32", CharSet = CharSet.Ansi, ExactSpelling = true)]
        static extern IntPtr GetProcAddress(IntPtr module, string name);

        delegate IntPtr GetApiBase();
        delegate IntPtr GetApi(uint version);
        delegate IntPtr GetText();
        public delegate IntPtr FnP(IntPtr a);
        public delegate int FnType(IntPtr a);
        public delegate void Release(IntPtr a);
        public delegate IntPtr FnOut(out IntPtr a);
        public delegate IntPtr FnPOut(IntPtr a, out IntPtr b);
        public delegate IntPtr FnPOutN(IntPtr a, out UIntPtr b);
        public delegate IntPtr FnPInt(IntPtr a, int b);
        public delegate IntPtr FnPP(IntPtr a, IntPtr b);
        public delegate IntPtr FnEnv(int level, [MarshalAs(UnmanagedType.LPStr)] string id, out IntPtr env);
        public delegate IntPtr FnMem(int type, int mem, out IntPtr info);
        public delegate IntPtr FnSession(IntPtr env, [MarshalAs(UnmanagedType.LPWStr)] string path, IntPtr options, out IntPtr session);
        public delegate IntPtr FnEntry(IntPtr options, [MarshalAs(UnmanagedType.LPStr)] string key, [MarshalAs(UnmanagedType.LPStr)] string value);
        public delegate IntPtr FnName(IntPtr session, UIntPtr index, IntPtr allocator, out IntPtr name);
        public delegate IntPtr FnTypeInfo(IntPtr session, UIntPtr index, out IntPtr info);
        public delegate IntPtr FnDims(IntPtr info, [Out] long[] dims, UIntPtr count);
        public delegate IntPtr FnTensor(IntPtr mem, IntPtr data, UIntPtr bytes, long[] shape, UIntPtr rank, int type, out IntPtr value);
        public delegate IntPtr FnRun(IntPtr session, IntPtr options, IntPtr[] inNames, IntPtr[] inputs, UIntPtr nIn, IntPtr[] outNames, UIntPtr nOut, [In, Out] IntPtr[] outputs);
        public delegate IntPtr FnRegister(IntPtr env, [MarshalAs(UnmanagedType.LPStr)] string name, [MarshalAs(UnmanagedType.LPWStr)] string path);
        public delegate IntPtr FnDevices(IntPtr env, out IntPtr devices, out UIntPtr count);
        public delegate IntPtr FnAppend(IntPtr options, IntPtr env, IntPtr[] devices, UIntPtr nDevices, IntPtr[] keys, IntPtr[] values, UIntPtr nOptions);

        readonly IntPtr api;
        readonly Dictionary<int, Delegate> cache = new Dictionary<int, Delegate>();
        public readonly string Version;

        public Ort(string dll)
        {
            IntPtr module = LoadLibraryEx(dll, IntPtr.Zero, LoadWithAlteredSearchPath);
            if (module == IntPtr.Zero) throw new Exception("cannot load " + dll + " (error " + Marshal.GetLastWin32Error() + ")");
            IntPtr entry = GetProcAddress(module, "OrtGetApiBase");
            if (entry == IntPtr.Zero) throw new Exception("not an ONNX Runtime library: " + dll);
            IntPtr b = ((GetApiBase)Marshal.GetDelegateForFunctionPointer(entry, typeof(GetApiBase)))();
            api = ((GetApi)Marshal.GetDelegateForFunctionPointer(Marshal.ReadIntPtr(b, 0), typeof(GetApi)))(ApiVersion);
            Version = Marshal.PtrToStringAnsi(((GetText)Marshal.GetDelegateForFunctionPointer(Marshal.ReadIntPtr(b, IntPtr.Size), typeof(GetText)))());
            if (api == IntPtr.Zero) throw new Exception("ONNX Runtime " + Version + " is too old");
        }

        public T Fn<T>(int index) where T : class
        {
            lock (cache)
            {
                Delegate d;
                if (!cache.TryGetValue(index, out d))
                    cache[index] = d = Marshal.GetDelegateForFunctionPointer(Marshal.ReadIntPtr(api, index * IntPtr.Size), typeof(T));
                return (T)(object)d;
            }
        }

        /// <summary>Throws the error text of a failed call.</summary>
        public void Check(IntPtr status)
        {
            if (status == IntPtr.Zero) return;
            string text = Marshal.PtrToStringAnsi(Fn<FnP>(2)(status));
            Fn<Release>(93)(status);
            throw new Exception(text);
        }
    }

    /// <summary>A model that is ready to run. Input: bytes, output: 32-bit floats.</summary>
    sealed class NpuModel
    {
        /// <summary>
        /// How many runs can be here at once: while one is on the NPU, the input of the next is made ready, so that the
        /// NPU doesn't have to wait. The page sends as many (NPU_LANES in src/tracking/session.ts).
        /// </summary>
        const int Slots = 3;

        /// <summary>Memory for the input of one run.</summary>
        sealed class Slot
        {
            public byte[] Bytes;
            public float[] Data;
            public IntPtr Input;
        }

        [DllImport("kernel32", EntryPoint = "RtlMoveMemory")]
        static extern void Copy(IntPtr to, IntPtr from, UIntPtr bytes);

        readonly Ort ort;
        readonly IntPtr session, inName, outName;
        readonly BlockingCollection<Slot> free = new BlockingCollection<Slot>();
        readonly object npu = new object();
        public readonly string Name;
        /// <summary>How many numbers go in and come out (0 = differs).</summary>
        public readonly int Inputs, Outputs;
        /// <summary>One slot's part of the memory shared with the page: first the output, then the input.</summary>
        public int Part { get { return 4 * Outputs + (Inputs + 3) / 4 * 4; } }
        IntPtr shared;
        int sharedId;
        public double Seconds;
        /// <summary>every step runs on the NPU (otherwise some are done by the CPU)</summary>
        public bool AllOnNpu;
        public bool FromCache;

        public NpuModel(Ort ort, string name, IntPtr session, IntPtr memory)
        {
            this.ort = ort;
            this.session = session;
            Name = name;
            IntPtr allocator;
            ort.Check(ort.Fn<Ort.FnOut>(78)(out allocator));
            ort.Check(ort.Fn<Ort.FnName>(36)(session, UIntPtr.Zero, allocator, out inName));
            ort.Check(ort.Fn<Ort.FnName>(37)(session, UIntPtr.Zero, allocator, out outName));
            long[] dims = Shape(33);
            Inputs = Count(dims);
            Outputs = Count(Shape(34));
            if (Inputs == 0) throw new Exception(name + ": the model needs a fixed input size");
            for (int i = 0; i < Slots; i++)
            {
                Slot s = new Slot { Bytes = new byte[Inputs], Data = new float[Inputs] };
                IntPtr pinned = GCHandle.Alloc(s.Data, GCHandleType.Pinned).AddrOfPinnedObject();
                ort.Check(ort.Fn<Ort.FnTensor>(49)(memory, pinned, (UIntPtr)(4UL * (ulong)Inputs), dims, (UIntPtr)dims.Length, 1, out s.Input));
                free.Add(s);
            }
        }

        /// <summary>Shape of the input (33) or the output (34).</summary>
        long[] Shape(int function)
        {
            IntPtr info, tensor;
            UIntPtr rank;
            ort.Check(ort.Fn<Ort.FnTypeInfo>(function)(session, UIntPtr.Zero, out info));
            ort.Check(ort.Fn<Ort.FnPOut>(55)(info, out tensor));
            ort.Check(ort.Fn<Ort.FnPOutN>(61)(tensor, out rank));
            long[] dims = new long[(int)rank];
            ort.Check(ort.Fn<Ort.FnDims>(62)(tensor, dims, rank));
            ort.Fn<Ort.Release>(98)(info);
            return dims;
        }

        static int Count(long[] dims)
        {
            long n = 1;
            foreach (long d in dims) n *= Math.Max(0, d);
            return (int)n;
        }

        /// <summary>
        /// Use other memory together with the page from now on: `make` gets its size and gives its address (zero = none).
        /// The memory used before is free afterwards. Returns its number; requests for older memory are refused.
        /// </summary>
        public int Share(Func<int, int, IntPtr> make)
        {
            if (Outputs == 0) return 0;
            List<Slot> all = new List<Slot>();
            // no run may be using the old one
            while (all.Count < Slots) all.Add(free.Take());
            try
            {
                shared = IntPtr.Zero;
                shared = make(Slots * Part, ++sharedId);
                return shared == IntPtr.Zero ? 0 : sharedId;
            }
            finally
            {
                foreach (Slot s in all) free.Add(s);
            }
        }

        /// <summary>Runs the model on a part of the shared memory and leaves the result there.</summary>
        public void Run(int memory, int part, float scale)
        {
            Run(delegate(byte[] bytes)
            {
                if (memory != sharedId || shared == IntPtr.Zero || part < 0 || part >= Slots) throw new Exception(Name + ": wrong memory");
                Marshal.Copy(shared + part * Part + 4 * Outputs, bytes, 0, Inputs);
            }, scale, delegate(IntPtr result, int count)
            {
                if (count != Outputs) throw new Exception(Name + ": " + count + " results instead of " + Outputs);
                Copy(shared + part * Part, result, (UIntPtr)(4UL * (ulong)count));
            });
        }

        /// <summary>Runs the model on bytes.</summary>
        public byte[] Run(Action<byte[]> read, float scale)
        {
            byte[] answer = null;
            Run(read, scale, delegate(IntPtr result, int count)
            {
                answer = new byte[4 * count];
                Marshal.Copy(result, answer, 0, answer.Length);
            });
            return answer;
        }

        /// <summary>
        /// Runs the model on bytes / scale: `read` gets the bytes, `write` takes the 32-bit floats. Can be called for
        /// several inputs at once; the NPU does them one by one.
        /// </summary>
        void Run(Action<byte[]> read, float scale, Action<IntPtr, int> write)
        {
            float[] value = new float[256];
            for (int i = 0; i < value.Length; i++) value[i] = i / scale;
            Slot s = free.Take();
            try
            {
                read(s.Bytes);
                byte[] b = s.Bytes;
                float[] d = s.Data;
                for (int i = 0; i < d.Length && i < b.Length; i++) d[i] = value[b[i]];
                IntPtr[] outputs = new IntPtr[1];
                lock (npu)
                    ort.Check(ort.Fn<Ort.FnRun>(9)(session, IntPtr.Zero, new[] { inName }, new[] { s.Input }, (UIntPtr)1, new[] { outName }, (UIntPtr)1, outputs));
                try
                {
                    IntPtr shape, p;
                    UIntPtr count;
                    ort.Check(ort.Fn<Ort.FnPOut>(65)(outputs[0], out shape));
                    ort.Check(ort.Fn<Ort.FnPOutN>(64)(shape, out count));
                    ort.Fn<Ort.Release>(99)(shape);
                    ort.Check(ort.Fn<Ort.FnPOut>(51)(outputs[0], out p));
                    write(p, (int)count);
                }
                finally
                {
                    ort.Fn<Ort.Release>(96)(outputs[0]);
                }
            }
            finally
            {
                free.Add(s);
            }
        }

        public void Close()
        {
            for (int i = 0; i < Slots; i++) ort.Fn<Ort.Release>(96)(free.Take().Input);
            ort.Fn<Ort.Release>(95)(session);
        }
    }

    /// <summary>
    /// Runs the editor's models on the NPU of a Snapdragon PC (ONNX Runtime + Qualcomm's QNN execution provider).
    /// Preparing a model for the NPU takes a while; the result is kept in a folder and used the next time.
    /// </summary>
    sealed class Npu
    {
        const string Ep = "QNNExecutionProvider";
        const int NpuType = 2;

        readonly string runtime, models, cacheDir;
        readonly bool testCpu;
        readonly Action<string> log;
        readonly Dictionary<string, NpuModel> loaded = new Dictionary<string, NpuModel>();
        readonly object gate = new object(), startGate = new object();
        Ort ort;
        IntPtr env, memory;
        IntPtr[] devices = new IntPtr[0];
        bool started;

        /// <summary>null while there is no usable NPU</summary>
        public string Device;
        public string Error;
        public string Version { get { return ort == null ? "" : ort.Version; } }

        /// <param name="testCpu">pretend that the CPU is the NPU, to try the program on another PC</param>
        public Npu(string runtime, string models, string cacheDir, bool testCpu, Action<string> log)
        {
            this.runtime = runtime;
            this.models = models;
            this.cacheDir = cacheDir;
            this.testCpu = testCpu;
            this.log = log;
        }

        public void Start()
        {
            lock (startGate)
            {
                if (started) return;
                started = true;
                try
                {
                    if (!Directory.Exists(runtime)) throw new Exception("this edition has no NPU part");
                    ort = new Ort(Path.Combine(runtime, "onnxruntime.dll"));
                    ort.Check(ort.Fn<Ort.FnEnv>(3)(3, "badminton-hud", out env));
                    ort.Check(ort.Fn<Ort.FnMem>(69)(0, 0, out memory));
                    if (testCpu) Device = "CPU (test)";
                    else FindNpu();
                }
                catch (Exception e)
                {
                    Error = e.Message;
                }
                log("ONNX Runtime " + Version + ", NPU: " + (Device ?? "none, " + Error));
            }
        }

        void FindNpu()
        {
            string dll = Path.Combine(runtime, "onnxruntime_providers_qnn.dll");
            if (!File.Exists(dll)) throw new Exception("the NPU files are missing");
            ort.Check(ort.Fn<Ort.FnRegister>(301)(env, Ep, dll));
            IntPtr list;
            UIntPtr count;
            ort.Check(ort.Fn<Ort.FnDevices>(303)(env, out list, out count));
            List<IntPtr> found = new List<IntPtr>();
            for (int i = 0; i < (int)count; i++)
            {
                IntPtr d = Marshal.ReadIntPtr(list, i * IntPtr.Size);
                if (Marshal.PtrToStringAnsi(ort.Fn<Ort.FnP>(312)(d)) != Ep) continue;
                IntPtr hardware = ort.Fn<Ort.FnP>(316)(d);
                if (ort.Fn<Ort.FnType>(307)(hardware) != NpuType) continue;
                found.Add(d);
                Device = Marshal.PtrToStringAnsi(ort.Fn<Ort.FnP>(309)(hardware)) + " NPU";
            }
            devices = found.ToArray();
            if (devices.Length == 0) throw new Exception("no NPU found (the driver may be too old)");
        }

        /// <summary>The file for the NPU if there is a special one, else the one the browser uses.</summary>
        string ModelFile(string name)
        {
            foreach (char c in name) if (!(char.IsLetterOrDigit(c) || c == '_')) throw new Exception("bad model name");
            string special = Path.Combine(models, "npu", name + ".onnx");
            string file = File.Exists(special) ? special : Path.Combine(models, name + ".onnx");
            if (!File.Exists(file)) throw new Exception("model file missing: " + name + ".onnx");
            return file;
        }

        public NpuModel Load(string name)
        {
            Start();
            lock (gate)
            {
                NpuModel m;
                if (loaded.TryGetValue(name, out m)) return m;
                if (Device == null) throw new Exception(Error);
                string file = ModelFile(name);
                Stopwatch clock = Stopwatch.StartNew();
                if (testCpu) m = Open(name, file, false, false, null);
                else
                {
                    string dir = Path.Combine(cacheDir, name + "-" + Stamp(file));
                    string ready = Path.Combine(dir, "model.onnx"), done = Path.Combine(dir, "done");
                    if (File.Exists(done)) m = Try(name, ready, true, null, "the prepared model");
                    if (m != null) m.FromCache = true;
                    else
                    {
                        Forget(name);
                        try { Directory.CreateDirectory(dir); } catch (Exception e) { log(e.Message); }
                        m = Try(name, file, true, ready, "preparing and keeping it");
                        if (m != null && File.Exists(ready)) File.WriteAllText(done, "");
                        if (m == null) m = Try(name, file, true, null, "everything on the NPU");
                        if (m != null) m.AllOnNpu = true;
                        else m = Open(name, file, true, false, null);
                    }
                    if (m.FromCache) m.AllOnNpu = true;
                }
                m.Seconds = clock.Elapsed.TotalSeconds;
                log(name + ": ready after " + m.Seconds.ToString("0.0") + " s" + (m.FromCache ? " (kept from last time)" : "") + (m.AllOnNpu || testCpu ? "" : ", PARTLY ON THE CPU"));
                loaded[name] = m;
                return m;
            }
        }

        NpuModel Try(string name, string file, bool strict, string keepAs, string what)
        {
            try
            {
                return Open(name, file, true, strict, keepAs);
            }
            catch (Exception e)
            {
                log(name + ", " + what + ": " + e.Message);
                return null;
            }
        }

        NpuModel Open(string name, string file, bool onNpu, bool strict, string keepAs)
        {
            IntPtr options, session;
            ort.Check(ort.Fn<Ort.FnOut>(10)(out options));
            List<IntPtr> texts = new List<IntPtr>();
            try
            {
                Ort.FnEntry entry = ort.Fn<Ort.FnEntry>(130);
                // one step that the NPU can't do makes the load fail instead of quietly using the CPU
                if (strict) ort.Check(entry(options, "session.disable_cpu_ep_fallback", "1"));
                if (keepAs != null)
                {
                    ort.Check(entry(options, "ep.context_enable", "1"));
                    ort.Check(entry(options, "ep.context_file_path", keepAs));
                    ort.Check(entry(options, "ep.context_embed_mode", "0"));
                }
                if (onNpu)
                {
                    string[] settings = {
                        "backend_path", Path.Combine(runtime, "QnnHtp.dll"),
                        "htp_performance_mode", "burst",
                        "htp_graph_finalization_optimization_mode", "3",
                    };
                    IntPtr[] keys = new IntPtr[settings.Length / 2], values = new IntPtr[settings.Length / 2];
                    for (int i = 0; i < settings.Length; i++)
                    {
                        byte[] utf8 = Encoding.UTF8.GetBytes(settings[i] + "\0");
                        IntPtr p = Marshal.AllocHGlobal(utf8.Length);
                        Marshal.Copy(utf8, 0, p, utf8.Length);
                        texts.Add(p);
                        (i % 2 == 0 ? keys : values)[i / 2] = p;
                    }
                    ort.Check(ort.Fn<Ort.FnAppend>(304)(options, env, devices, (UIntPtr)devices.Length, keys, values, (UIntPtr)keys.Length));
                }
                ort.Check(ort.Fn<Ort.FnSession>(7)(env, file, options, out session));
                return new NpuModel(ort, name, session, memory);
            }
            finally
            {
                foreach (IntPtr p in texts) Marshal.FreeHGlobal(p);
                ort.Fn<Ort.Release>(100)(options);
            }
        }

        /// <summary>The same model on the CPU, to compare the results.</summary>
        public NpuModel OpenOnCpu(string name)
        {
            return Open(name, ModelFile(name), false, false, null);
        }

        /// <summary>Changes when the model or the NPU files change: then the kept result no longer fits.</summary>
        string Stamp(string file)
        {
            StringBuilder s = new StringBuilder(ort.Version);
            foreach (string f in new[] { file, Path.Combine(runtime, "onnxruntime_providers_qnn.dll"), Path.Combine(runtime, "QnnHtp.dll") })
                if (File.Exists(f)) s.Append('|').Append(new FileInfo(f).Length);
            uint h = 2166136261;
            foreach (char c in s.ToString()) h = unchecked((h ^ c) * 16777619);
            return h.ToString("x8");
        }

        void Forget(string name)
        {
            if (!Directory.Exists(cacheDir)) return;
            foreach (string d in Directory.GetDirectories(cacheDir, name + "-????????"))
                try { Directory.Delete(d, true); } catch (Exception e) { log(e.Message); }
        }
    }
}
