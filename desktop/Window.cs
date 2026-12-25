using System;
using System.Collections.Generic;
using System.Drawing;
using System.Runtime.InteropServices;
using System.Windows.Forms;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

namespace BadmintonHud
{
    /// <summary>The program's window: shows the editor page with the WebView2 that is part of Windows.</summary>
    sealed class Window : Form
    {
        readonly WebView2 view = new WebView2();
        readonly string address, data;
        readonly Action<string> log;
        readonly Dictionary<string, CoreWebView2SharedBuffer> shared = new Dictionary<string, CoreWebView2SharedBuffer>();

        [DllImport("dwmapi")]
        static extern int DwmSetWindowAttribute(IntPtr window, int what, ref int value, int size);

        public Window(string title, string address, string data, Action<string> log)
        {
            this.address = address;
            this.data = data;
            this.log = log;
            Text = title;
            Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath);
            BackColor = view.DefaultBackgroundColor = Color.FromArgb(5, 10, 12);
            Rectangle screen = Screen.PrimaryScreen.WorkingArea;
            Size = new Size(screen.Width * 4 / 5, screen.Height * 4 / 5);
            StartPosition = FormStartPosition.CenterScreen;
            WindowState = FormWindowState.Maximized;
            view.Dock = DockStyle.Fill;
            Controls.Add(view);
        }

        /// <summary>
        /// Gives the page memory that the program can use too, in place of what it had under this name; the page gets the
        /// number with it. Returns the address, or zero if this Windows can't do that.
        /// </summary>
        public IntPtr ShareMemory(string name, int size, int id)
        {
            try
            {
                return (IntPtr)Invoke(new Func<IntPtr>(delegate
                {
                    CoreWebView2SharedBuffer old, now = view.CoreWebView2.Environment.CreateSharedBuffer((ulong)size);
                    if (shared.TryGetValue(name, out old)) old.Dispose();
                    shared[name] = now;
                    view.CoreWebView2.PostSharedBufferToScript(now, CoreWebView2SharedBufferAccess.ReadWrite, "{\"memory\":" + id + "}");
                    return now.Buffer;
                }));
            }
            catch (Exception e)
            {
                log("shared memory: " + e.Message);
                return IntPtr.Zero;
            }
        }

        protected override void OnHandleCreated(EventArgs e)
        {
            base.OnHandleCreated(e);
            int dark = 1;
            DwmSetWindowAttribute(Handle, 20, ref dark, 4);
        }

        protected override async void OnLoad(EventArgs e)
        {
            base.OnLoad(e);
            try
            {
                CoreWebView2EnvironmentOptions options = new CoreWebView2EnvironmentOptions();
                // tracking and finding go on at full speed while another window is in front; exporting may play the video
                options.AdditionalBrowserArguments =
                    "--disable-backgrounding-occluded-windows --disable-renderer-backgrounding --disable-background-timer-throttling --autoplay-policy=no-user-gesture-required --disable-features=CalculateNativeWinOcclusion";
                CoreWebView2Environment env = await CoreWebView2Environment.CreateAsync(null, data, options);
                await view.EnsureCoreWebView2Async(env);
                log("WebView2 " + env.BrowserVersionString);
                view.CoreWebView2.Settings.IsStatusBarEnabled = false;
                view.CoreWebView2.ProcessFailed += delegate(object s, CoreWebView2ProcessFailedEventArgs f) { log("browser: " + f.ProcessFailedKind); };
                view.CoreWebView2.Navigate(address);
            }
            catch (Exception error)
            {
                log(error.ToString());
                MessageBox.Show(
                    Program.Text(
                        "打不开窗口。请确认已安装 Microsoft Edge WebView2 Runtime。",
                        "창을 열 수 없습니다. Microsoft Edge WebView2 Runtime이 설치되어 있는지 확인하세요.",
                        "The window can't be opened. Please check that the Microsoft Edge WebView2 Runtime is installed.") + "\n\n" + error.Message,
                    Text, MessageBoxButtons.OK, MessageBoxIcon.Error);
                Close();
            }
        }
    }
}
