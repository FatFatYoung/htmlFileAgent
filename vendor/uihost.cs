using System;
using System.Drawing;
using System.Globalization;
using System.IO;
using System.Security.Cryptography;
using System.Security.Cryptography.X509Certificates;
using System.Windows.Forms;

class UiHost
{
    [STAThread]
    static int Main(string[] args)
    {
        Application.EnableVisualStyles();
        Application.SetCompatibleTextRenderingDefault(false);

        if (args.Length >= 1 && args[0] == "--msg")
        {
            string text = args.Length >= 2 ? args[1] : "";
            string title = args.Length >= 3 ? args[2] : "htmlFileAgent";
            bool sysZh = IsChineseUI();
            if (title == "Information") title = sysZh ? "htmlFileAgent 提示" : "htmlFileAgent";
            MessageBoxIcon icon = MessageBoxIcon.Information;
            if (args.Length >= 4)
            {
                string ic = args[3];
                if (ic == "Error") icon = MessageBoxIcon.Error;
                else if (ic == "Warning") icon = MessageBoxIcon.Warning;
            }
            MessageBox.Show(text, title, MessageBoxButtons.OK, icon);
            return 0;
        }

        if (args.Length >= 2 && args[0] == "--lang")
        {
            string res = LangDialog();
            try { File.WriteAllText(args[1], res, new System.Text.UTF8Encoding(false)); } catch { }
            return 0;
        }

        if (args.Length >= 5 && args[0] == "--make-cert")
        {
            return MakeCert(args[1], args[2], args[3], args[4]);
        }

        if (args.Length >= 2 && args[0] == "--remove-root-cert")
        {
            return RemoveRootCerts(args[1]);
        }

        return 1;
    }

    static bool IsChineseUI()
    {
        try
        {
            return string.Equals(CultureInfo.CurrentUICulture.TwoLetterISOLanguageName, "zh", StringComparison.OrdinalIgnoreCase);
        }
        catch { return false; }
    }

    static string LangDialog()
    {
        bool sysZh = IsChineseUI();
        Form f = new Form();
        f.Text = "htmlFileAgent Installer";
        f.FormBorderStyle = FormBorderStyle.FixedDialog;
        f.MaximizeBox = false;
        f.MinimizeBox = false;
        f.StartPosition = FormStartPosition.CenterScreen;
        f.ClientSize = new Size(440, 260);
        f.BackColor = Color.FromArgb(240, 240, 240);
        f.TopMost = true;

        Label lbl = new Label();
        lbl.Text = "Please select language / \u8bf7\u9009\u62e9\u8bed\u8a00";
        lbl.Font = new Font("Microsoft YaHei", 16f, FontStyle.Bold);
        lbl.AutoSize = true;
        lbl.BackColor = Color.Transparent;
        f.Controls.Add(lbl);
        lbl.Left = (f.ClientSize.Width - lbl.PreferredWidth) / 2;
        lbl.Top = 28;

        RadioButton rEn = new RadioButton();
        rEn.Text = "English";
        rEn.Font = new Font("Microsoft YaHei", 13f);
        rEn.AutoSize = true;
        rEn.Checked = !sysZh;
        f.Controls.Add(rEn);
        rEn.Left = (f.ClientSize.Width - rEn.PreferredSize.Width) / 2;
        rEn.Top = 96;

        RadioButton rZh = new RadioButton();
        rZh.Text = "\u7b80\u4f53\u4e2d\u6587";
        rZh.Font = new Font("Microsoft YaHei", 13f);
        rZh.AutoSize = true;
        rZh.Checked = sysZh;
        f.Controls.Add(rZh);
        rZh.Left = (f.ClientSize.Width - rZh.PreferredSize.Width) / 2;
        rZh.Top = 142;

        Button ok = new Button();
        ok.Text = sysZh ? "\u786e\u5b9a" : "OK";
        ok.Size = new Size(120, 36);
        ok.Left = 92;
        ok.Top = 200;
        ok.Font = new Font("Microsoft YaHei", 10.5f);
        f.Controls.Add(ok);

        Button cancel = new Button();
        cancel.Text = sysZh ? "\u53d6\u6d88" : "Cancel";
        cancel.Size = new Size(120, 36);
        cancel.Left = 228;
        cancel.Top = 200;
        cancel.Font = new Font("Microsoft YaHei", 10.5f);
        f.Controls.Add(cancel);

        f.AcceptButton = ok;
        f.CancelButton = cancel;
        ok.Click += delegate { f.Tag = rZh.Checked ? "zh" : "en"; f.Close(); };
        cancel.Click += delegate { f.Tag = "cancel"; f.Close(); };
        f.FormClosing += delegate { if (f.Tag == null) f.Tag = "cancel"; };

        f.ShowDialog();
        return (string)f.Tag ?? "cancel";
    }

    static int MakeCert(string cn, string pfxPath, string cerPath, string pfxPass)
    {
        try
        {
            X509Store myStore = new X509Store(StoreName.My, StoreLocation.LocalMachine);
            myStore.Open(OpenFlags.ReadWrite);
            X509Store rootStore = new X509Store(StoreName.Root, StoreLocation.LocalMachine);
            rootStore.Open(OpenFlags.ReadWrite);
            try
            {
                X509Certificate2 old = null;
                foreach (X509Certificate2 c in myStore.Certificates)
                {
                    if (c.Subject != null && c.Subject.IndexOf(cn, StringComparison.OrdinalIgnoreCase) >= 0)
                    {
                        old = c;
                        break;
                    }
                }
                if (old != null) myStore.Remove(old);

                RSA rsa = RSA.Create(2048);
                CertificateRequest req = new CertificateRequest(
                    "CN=" + cn + " Local",
                    rsa,
                    HashAlgorithmName.SHA256,
                    RSASignaturePadding.Pkcs1
                );
                SubjectAlternativeNameBuilder san = new SubjectAlternativeNameBuilder();
                san.AddDnsName("localhost");
                san.AddIpAddress(System.Net.IPAddress.Loopback);
                san.AddIpAddress(System.Net.IPAddress.Parse("127.0.0.1"));
                san.AddIpAddress(System.Net.IPAddress.IPv6Loopback);
                req.CertificateExtensions.Add(san.Build());
                req.CertificateExtensions.Add(new X509BasicConstraintsExtension(false, false, 0, false));
                req.CertificateExtensions.Add(new X509KeyUsageExtension(
                    X509KeyUsageFlags.DigitalSignature | X509KeyUsageFlags.KeyEncipherment, false));
                req.CertificateExtensions.Add(new X509EnhancedKeyUsageExtension(
                    new OidCollection { new Oid("1.3.6.1.5.5.7.3.1") }, false));

                DateTimeOffset now = DateTimeOffset.UtcNow;
                using (X509Certificate2 cert = req.CreateSelfSigned(now.AddDays(-1), now.AddYears(10)))
                {
                    byte[] pfxBytes = cert.Export(X509ContentType.Pfx, pfxPass);
                    File.WriteAllBytes(pfxPath, pfxBytes);
                    byte[] cerBytes = cert.Export(X509ContentType.Cert);
                    File.WriteAllBytes(cerPath, cerBytes);

                    using (X509Certificate2 storeCert = new X509Certificate2(pfxBytes, pfxPass, X509KeyStorageFlags.MachineKeySet | X509KeyStorageFlags.PersistKeySet | X509KeyStorageFlags.Exportable))
                    {
                        myStore.Add(storeCert);
                    }
                    using (X509Certificate2 pubCert = new X509Certificate2(cerBytes))
                    {
                        rootStore.Add(pubCert);
                    }
                }
            }
            finally
            {
                myStore.Close();
                rootStore.Close();
            }
            return 0;
        }
        catch { return 1; }
    }

    static int RemoveRootCerts(string cn)
    {
        try
        {
            X509Store rootStore = new X509Store(StoreName.Root, StoreLocation.LocalMachine);
            rootStore.Open(OpenFlags.ReadWrite);
            try
            {
                X509Certificate2Collection toRemove = new X509Certificate2Collection();
                foreach (X509Certificate2 old in rootStore.Certificates)
                {
                    if (old.Subject != null && old.Subject.IndexOf(cn, StringComparison.OrdinalIgnoreCase) >= 0)
                        toRemove.Add(old);
                }
                rootStore.RemoveRange(toRemove);
            }
            finally { rootStore.Close(); }
            return 0;
        }
        catch { return 1; }
    }
}
