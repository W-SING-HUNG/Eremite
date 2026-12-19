using System;
using System.Collections;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Text.RegularExpressions;
using System.Web.Script.Serialization;
using System.Windows.Forms;
using Microsoft.Win32.SafeHandles;

internal static class EremiteLauncher
{
    // The HTTPS service is embedded by the distributor, never taken from a
    // deep link, user input or an unsigned adjacent configuration file.
    private static string ReadService(JavaScriptSerializer json, Dictionary<string,object> scope)
    {
        using (var stream = typeof(EremiteLauncher).Assembly.GetManifestResourceStream("Eremite.Service"))
        {
            bool account = scope.ContainsKey("mode") && (string)scope["mode"] == "account";
            if (!account && stream == null) return null;
            if (!account || stream == null || stream.Length > 16384) throw new InvalidDataException("service_binding_invalid");
            using (var data = new MemoryStream())
            using (var sha = System.Security.Cryptography.SHA256.Create())
            {
                stream.CopyTo(data);
                byte[] bytes = data.ToArray();
                string hash = BitConverter.ToString(sha.ComputeHash(bytes)).Replace("-", "").ToLowerInvariant();
                if (hash != (string)scope["serviceId"]) throw new InvalidDataException("service_binding_changed");
                var service = json.Deserialize<Dictionary<string,object>>(System.Text.Encoding.UTF8.GetString(bytes));
                if ((string)scope["origin"] != (string)service["origin"]) throw new InvalidDataException("service_origin_changed");
                return Convert.ToBase64String(bytes);
            }
        }
    }

    private static string RequestProof(JavaScriptSerializer json, string service, bool headless, string step)
    {
        var config = json.Deserialize<Dictionary<string,object>>(System.Text.Encoding.UTF8.GetString(Convert.FromBase64String(service)));
        // Non-interactive test input is possible ONLY for a loopback build.
        if (headless)
        {
            if (!config.ContainsKey("testCa")) throw new InvalidOperationException("interactive_signin_required");
            Console.WriteLine(json.Serialize(new { prompt = step }));
            return Console.ReadLine();
        }
        string origin = (string)config["origin"];
        bool login = step == "password";
        if (!login && step != "email" && step != "authenticator") throw new InvalidDataException("unknown_signin_step");
        using (var form = new Form())
        using (var titleFont = new System.Drawing.Font("Microsoft YaHei UI", 17, System.Drawing.FontStyle.Bold))
        using (var bodyFont = new System.Drawing.Font("Microsoft YaHei UI", 10))
        {
            form.Text = "Eremite";
            form.Font = bodyFont;
            form.Icon = System.Drawing.Icon.ExtractAssociatedIcon(Application.ExecutablePath);
            form.AutoScaleMode = AutoScaleMode.Dpi;
            form.StartPosition = FormStartPosition.CenterScreen;
            form.FormBorderStyle = FormBorderStyle.FixedDialog;
            form.MaximizeBox = false;
            form.MinimizeBox = false;
            form.BackColor = System.Drawing.Color.White;
            form.ClientSize = new System.Drawing.Size(458, login ? 402 : 316);
            var heading = new Label { Text = login ? "登录 Eremite" : "验证身份", Font = titleFont };
            heading.SetBounds(32, 25, 394, 40);
            var domain = new Label { Text = origin, ForeColor = System.Drawing.Color.DarkSlateGray, AutoEllipsis = true };
            domain.SetBounds(34, 75, 390, 30);
            var name = new TextBox { AccessibleName = "邮箱或账号", MaxLength = 128, TabIndex = 0 };
            if (login) {
                var label = new Label { Text = "邮箱或账号" };
                label.SetBounds(34, 116, 390, 25);
                name.SetBounds(34, 144, 390, 32);
                form.Controls.AddRange(new Control[] { label, name });
            }
            string caption = login ? "账号密码" : (step == "email" ? "请输入发送到邮箱的六位验证码" : "请输入验证器中的六位动态码");
            var hint = new Label { Text = caption };
            hint.SetBounds(34, login ? 191 : 116, 390, 26);
            var value = new TextBox { AccessibleName = caption, UseSystemPasswordChar = login, MaxLength = login ? 256 : 6, TabIndex = 1 };
            value.SetBounds(34, login ? 219 : 144, 390, 32);
            var submit = new Button { Text = login ? "下一步" : "验证并授权此设备", BackColor = System.Drawing.Color.FromArgb(24,32,48),
                ForeColor = System.Drawing.Color.White, FlatStyle = FlatStyle.Flat, TabIndex = 2 };
            submit.SetBounds(34, login ? 273 : 195, 390, 44);
            submit.Click += delegate {
                if ((login && (String.IsNullOrWhiteSpace(name.Text) || value.TextLength == 0)) ||
                    (!login && !Regex.IsMatch(value.Text, "^[0-9]{6}$"))) return;
                form.DialogResult = DialogResult.OK;
            };
            form.AcceptButton = submit;
            form.Controls.AddRange(new Control[] { heading, domain, hint, value, submit });
            var help = new LinkLabel { Text = login ? "创建账号或找回密码" : "登录帮助", TabIndex = 3 };
            help.SetBounds(34, login ? 340 : 259, 390, 33);
            help.LinkClicked += delegate {
                Process.Start(new ProcessStartInfo(origin + (login ? "/login" : "/help")) { UseShellExecute = true });
            };
            if (!config.ContainsKey("testCa")) form.Controls.Add(help);
            if (form.ShowDialog() != DialogResult.OK) return null;
            string result = login ? json.Serialize(new { login = name.Text.Trim(), password = value.Text }) :
                json.Serialize(new { code = value.Text });
            value.Clear();
            return Convert.ToBase64String(System.Text.Encoding.UTF8.GetBytes(result));
        }
    }


    [STAThread]
    private static int Main(string[] args)
    {
        bool headless = Array.IndexOf(args, "--headless") >= 0;
        bool probe = Array.IndexOf(args, "--startup-probe") >= 0;
        bool switchAccount = Array.IndexOf(args, "--sign-in") >= 0;
        try
        {
            if (args.Length > 1 || (args.Length == 1 && !headless && !probe && !switchAccount))
                throw new InvalidDataException("launch_arguments_invalid");
            string app = Path.GetFullPath(AppDomain.CurrentDomain.BaseDirectory).TrimEnd(Path.DirectorySeparatorChar);
            string root = Directory.GetParent(app).FullName;
            string parent = Directory.GetParent(root).FullName;
            RequireDirectory(app);
            var json = new JavaScriptSerializer();
            var installation = ReadMarker(json, Path.Combine(root, ".eremite-installed.json"));
            var scope = ReadMarker(json, Path.Combine(parent, ".eremite-install-scope.json"));
            if ((string)installation["kind"] != "eremite-isolated-windows-install" ||
                !String.Equals((string)installation["root"], root, StringComparison.OrdinalIgnoreCase) ||
                !String.Equals(Path.GetFileName(app), "app", StringComparison.Ordinal) ||
                !Regex.IsMatch(Path.GetFileName(root), "^eremite-[a-zA-Z0-9-]{1,32}$") ||
                !Regex.IsMatch((string)installation["artifactSha256"], "^[a-f0-9]{64}$") ||
                Convert.ToInt32(installation["launcherProtocol"]) != 2 ||
                (string)scope["kind"] != "eremite-isolated-install-scope" ||
                !String.Equals((string)scope["root"], parent, StringComparison.OrdinalIgnoreCase))
                throw new InvalidDataException("installation_marker_invalid");
            string review = (string)installation["reviewRoot"];
            RequireDirectory(review);
            string service = ReadService(json, scope);
            if (switchAccount && service == null) throw new InvalidDataException("account_service_required");
            var fixture = service == null ? ReadMarker(json, Path.Combine(review, ".eremite-synthetic-review.json")) : scope;
            if ((service == null ? (string)fixture["kind"] != "eremite-cloud-synthetic-review" :
                !String.Equals(review, parent, StringComparison.OrdinalIgnoreCase)) ||
                (string)fixture["reviewId"] != (string)scope["reviewId"])
                throw new InvalidDataException("installation_scope_invalid");

            string node = Path.Combine(app, "runtime", "node.exe");
            string launch = Path.Combine(app, "scripts", "unified-native-review.mjs");
            RequirePlain(node);
            RequirePlain(launch);
            string fence = Path.Combine(parent, "update.lease");
            FileStream launchFence = null;
            try
            {
                if (probe)
                {
                    if (!installation.ContainsKey("upgradeFromArtifact") || !IsHeld(fence))
                        throw new InvalidDataException("startup_probe_requires_update_lease");
                }
                else launchFence = OpenLease(fence);
                var activePath = Path.Combine(parent, "active-release.json");
                var active = File.Exists(activePath) ? ReadMarker(json, activePath) : null;
                if (!probe && (active == null ? installation.ContainsKey("upgradeFromArtifact") :
                    (string)active["kind"] != "eremite-active-release" ||
                    (string)active["slot"] != Path.GetFileName(root) ||
                    (string)active["artifactSha256"] != (string)installation["artifactSha256"] ||
                    (string)active["reviewId"] != (string)scope["reviewId"]))
                    throw new InvalidDataException("installation_slot_not_active");
                if (probe && active != null && (string)active["slot"] == Path.GetFileName(root))
                    throw new InvalidDataException("startup_probe_slot_already_active");

                using (var authority = probe ? null : OpenLease(Path.Combine(parent, "workspace.lease")))
                using (var runtime = OpenLease(Path.Combine(root, "runtime.lease")))
                {
                    if (launchFence != null) { launchFence.Dispose(); launchFence = null; }
                    int status = RunHost(json, node, launch, app, installation, headless, probe, switchAccount, service, (string)scope["reviewId"]);
                    if (status != 0 && !headless && !probe) throw new IOException("native_host_not_ready");
                    return status;
                }
            }
            finally { if (launchFence != null) launchFence.Dispose(); }
        }
        catch (Exception error)
        {
            if (headless || probe) Console.Error.WriteLine(error.Message);
            else MessageBox.Show("无法打开工作区。请检查登录信息与网络，并确认其他实例或更新已结束。设备授权失效时，请重新登录。", "Eremite",
                MessageBoxButtons.OK, MessageBoxIcon.Error);
            return 1;
        }
    }

    private static int RunHost(JavaScriptSerializer json, string node, string launch, string app,
                                Dictionary<string, object> installation, bool headless, bool probe, bool switchAccount, string service, string installationId)
    {
        var start = new ProcessStartInfo(node, "\"" + launch + "\" --product" + (probe ? " --startup-probe" : ""));
        start.WorkingDirectory = app;
        start.UseShellExecute = false;
        start.CreateNoWindow = true;
        start.RedirectStandardInput = true;
        start.RedirectStandardOutput = true;
        start.RedirectStandardError = true;
        var remove = new List<string>();
        foreach (DictionaryEntry variable in start.EnvironmentVariables)
        {
            string name = (string)variable.Key;
            if (name.StartsWith("EREMITE_", StringComparison.OrdinalIgnoreCase) ||
                name.StartsWith("NODE_", StringComparison.OrdinalIgnoreCase) ||
                name.EndsWith("API_KEY", StringComparison.OrdinalIgnoreCase))
                remove.Add(name);
        }
        foreach (string name in remove) start.EnvironmentVariables.Remove(name);
        if (service == null) start.EnvironmentVariables["EREMITE_NATIVE_REVIEW_ROOT"] = (string)installation["reviewRoot"];
        else {
            if (switchAccount) start.EnvironmentVariables["EREMITE_NATIVE_SIGN_IN"] = "1";
            start.EnvironmentVariables["EREMITE_NATIVE_ACCOUNT_SERVICE"] = service;
            start.EnvironmentVariables["EREMITE_NATIVE_INSTALLATION_ID"] = installationId;
        }
        start.EnvironmentVariables["EREMITE_NATIVE_DESKTOP_ARTIFACT"] = Path.Combine(app, ".next-cloud");
        start.EnvironmentVariables["EREMITE_TOOL_WORKSPACE_DIR"] = (string)installation["toolTempRoot"];
        if (installation.ContainsKey("upgradeFromRelease"))
            start.EnvironmentVariables["EREMITE_NATIVE_UPGRADE_FROM_RELEASE"] = (string)installation["upgradeFromRelease"];
        if (installation.ContainsKey("upgradeFromArtifact"))
            start.EnvironmentVariables["EREMITE_NATIVE_UPGRADE_FROM_ARTIFACT"] = (string)installation["upgradeFromArtifact"];
        using (var job = CreateHostJob())
        using (var host = Process.Start(start))
        {
            host.ErrorDataReceived += delegate(object sender, DataReceivedEventArgs item) {
                if ((headless || probe) && item.Data != null) Console.Error.WriteLine(item.Data);
            };
            host.BeginErrorReadLine();
            try
            {
                // The child cannot touch its replica until it is attached
                // to a job that terminates the entire launcher process tree.
                if (!AssignProcessToJobObject(job, host.Handle))
                    throw new Win32Exception(Marshal.GetLastWin32Error(), "host_job_assignment_failed");
                host.StandardInput.WriteLine("EREMITE-LAUNCH-2");
                if (service == null || probe) host.StandardInput.Close();
                bool opened = false;
                string line;
                while ((line = host.StandardOutput.ReadLine()) != null)
                {
                    if (opened || !line.StartsWith("{", StringComparison.Ordinal)) continue;
                    Dictionary<string, object> ready;
                    try { ready = json.Deserialize<Dictionary<string, object>>(line); }
                    catch (ArgumentException) { continue; }
                    if (ready == null || !ready.ContainsKey("event")) continue;
                    if (service != null && !probe && (string)ready["event"] == "account_proof") {
                        string proof = RequestProof(json, service, headless, (string)ready["step"]);
                        if (String.IsNullOrEmpty(proof)) return 0;
                        host.StandardInput.WriteLine(proof);
                        continue;
                    }
                    if (probe)
                    {
                        opened = (string)ready["event"] == "unified_native_probe_ready";
                        continue;
                    }
                    if ((string)ready["event"] != "unified_native_ready") continue;
                    var uri = new Uri((string)ready["launchUrl"]);
                    if (uri.Scheme != "http" || uri.Host != "127.0.0.1" || uri.AbsolutePath != "/workspace" ||
                        !String.IsNullOrEmpty(uri.Query) || !uri.Fragment.StartsWith("#device=", StringComparison.Ordinal))
                        throw new InvalidDataException("loopback_url_invalid");
                    if (service != null) host.StandardInput.Close();
                    if (headless) Console.WriteLine(line);
                    else Process.Start(new ProcessStartInfo(uri.AbsoluteUri) { UseShellExecute = true });
                    opened = true;
                }
                host.WaitForExit();
                return opened ? host.ExitCode : 2;
            }
            finally
            {
                if (!host.HasExited) { host.Kill(); host.WaitForExit(); }
            }
        }
    }

    private static FileStream OpenLease(string filename)
    {
        if (File.Exists(filename)) RequirePlain(filename);
        return new FileStream(filename, FileMode.OpenOrCreate, FileAccess.ReadWrite, FileShare.None);
    }

    private static bool IsHeld(string filename)
    {
        RequirePlain(filename);
        try { using (var lease = OpenLease(filename)) { return false; } }
        catch (IOException error) { return (error.HResult & 0xffff) == 32; }
    }

    private static Dictionary<string, object> ReadMarker(JavaScriptSerializer json, string filename)
    {
        RequirePlain(filename);
        if (new FileInfo(filename).Length > 8192) throw new IOException("installation_marker_too_large");
        return json.Deserialize<Dictionary<string, object>>(File.ReadAllText(filename));
    }

    private static void RequireDirectory(string filename)
    {
        for (var directory = new DirectoryInfo(filename); directory != null; directory = directory.Parent)
            if (!directory.Exists || (directory.Attributes & FileAttributes.ReparsePoint) != 0)
                throw new IOException("installation_directory_invalid");
    }

    private static void RequirePlain(string filename)
    {
        if (!File.Exists(filename) || (File.GetAttributes(filename) & FileAttributes.ReparsePoint) != 0)
            throw new IOException("installation_file_invalid");
    }

    private static SafeFileHandle CreateHostJob()
    {
        var handle = CreateJobObject(IntPtr.Zero, null);
        if (handle.IsInvalid)
        {
            handle.Dispose();
            throw new Win32Exception(Marshal.GetLastWin32Error(), "host_job_creation_failed");
        }
        var information = new JobInformation();
        information.Basic.LimitFlags = 0x2000; // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
        if (!SetInformationJobObject(handle, 9, ref information, (uint)Marshal.SizeOf(typeof(JobInformation))))
        {
            int error = Marshal.GetLastWin32Error();
            handle.Dispose();
            throw new Win32Exception(error, "host_job_configuration_failed");
        }
        return handle;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct JobLimits
    {
        public long ProcessTime, JobTime;
        public uint LimitFlags;
        public UIntPtr MinimumWorkingSet, MaximumWorkingSet;
        public uint ActiveProcesses;
        public UIntPtr Affinity;
        public uint PriorityClass, SchedulingClass;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct IoCounters
    {
        public ulong ReadOperations, WriteOperations, OtherOperations, ReadBytes, WriteBytes, OtherBytes;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct JobInformation
    {
        public JobLimits Basic;
        public IoCounters Io;
        public UIntPtr ProcessMemory, JobMemory, PeakProcessMemory, PeakJobMemory;
    }

    [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
    private static extern SafeFileHandle CreateJobObject(IntPtr attributes, string name);
    [DllImport("kernel32.dll", SetLastError=true)]
    private static extern bool SetInformationJobObject(SafeFileHandle job, int informationClass, ref JobInformation information, uint bytes);
    [DllImport("kernel32.dll", SetLastError=true)]
    private static extern bool AssignProcessToJobObject(SafeFileHandle job, IntPtr process);
}
