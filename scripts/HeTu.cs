using System;
using System.IO;
using System.Text;
using System.Drawing;
using System.Diagnostics;
using System.Windows.Forms;
using System.Threading;
using System.Runtime.InteropServices;
using System.Windows.Threading;
[assembly:System.Reflection.AssemblyVersion("1.1.2.3001")]
[assembly:System.Reflection.AssemblyProduct("河图记忆")]
[assembly:System.Reflection.AssemblyInformationalVersion("1.1.2+20261230.1")]
class HeTu {
 static string TrayHint(string title,int online){
   string suffix=" · "+online+" 个 MCP 通道在线 · 单击打开";
   string text="河图记忆 · "+(String.IsNullOrWhiteSpace(title)?"正在切换":title.Replace('\n',' ').Replace('\r',' '));
   // .NET Framework NotifyIcon.Text accepts at most 63 UTF-16 code units.
   int n=63-suffix.Length;
   if(text.Length>n){
    n--;if(Char.IsHighSurrogate(text[n-1]))n--;
    text=text.Substring(0,n)+"…";
   }
   return text+suffix;
 }
 static readonly string root=AppDomain.CurrentDomain.BaseDirectory;
 static Process node;
 // x64 JOBOBJECT_EXTENDED_LIMIT_INFORMATION. Assign only the launcher
 // and its children. Other apps opened by the UI are outside the job.
 [StructLayout(LayoutKind.Explicit,Size=144)]
 struct JobLimits { [FieldOffset(16)] public uint Flags; }
 [DllImport("kernel32.dll",SetLastError=true)] static extern IntPtr CreateJobObject(IntPtr security,string name);
 [DllImport("kernel32.dll",SetLastError=true)] static extern bool SetInformationJobObject(IntPtr job,int kind,ref JobLimits limits,int size);
 [DllImport("kernel32.dll",SetLastError=true)] static extern bool AssignProcessToJobObject(IntPtr job,IntPtr process);
 [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
 static IntPtr job;
 static void BindService(){
   job=CreateJobObject(IntPtr.Zero,null);
   var limits=new JobLimits{Flags=0x2000};
   if(job==IntPtr.Zero || !SetInformationJobObject(job,9,ref limits,Marshal.SizeOf(typeof(JobLimits))) || !AssignProcessToJobObject(job,node.Handle)){
     if(job!=IntPtr.Zero)CloseHandle(job);
     job=IntPtr.Zero; // Restricted outer job. Retain the stdin/IPC shutdown path.
   }
 }
 static Process Run(bool offer){
   var start=new ProcessStartInfo(Path.Combine(root,@"runtime\node.exe"),"--disable-warning=ExperimentalWarning \""+Path.Combine(root,@"scripts\hetu.mjs")+"\" "+(offer?"--offer-workspace":"--desktop"));
   start.WorkingDirectory=offer?Environment.CurrentDirectory:root;
   start.CreateNoWindow=true;start.UseShellExecute=false;
   start.RedirectStandardInput=true;start.RedirectStandardOutput=true;
   if(!offer) start.EnvironmentVariables["HETU_NATIVE_UI"]="1";
   return Process.Start(start);
 }
 static int Pick(string kind){
   using(var owner=new Form{TopMost=true,ShowInTaskbar=false,Opacity=0}){
     owner.Show();string result="";
     if(kind=="folder"){
       using(var d=new FolderBrowserDialog{Description="选择文件夹",ShowNewFolderButton=true}){
         if(d.ShowDialog(owner)==DialogResult.OK) result=d.SelectedPath;
       }
     }else{
       using(var d=new OpenFileDialog{Filter=kind=="key"?"密钥 (*.key)|*.key":kind=="backup"?"河图个人备份 (*.hetubak)|*.hetubak":"项目回执 (receipt.json)|receipt.json",RestoreDirectory=true}){
         if(d.ShowDialog(owner)==DialogResult.OK) result=d.FileName;
       }
     }
     var bytes=Encoding.UTF8.GetBytes(result);
     using(var stream=Console.OpenStandardOutput()){stream.Write(bytes,0,bytes.Length);}
   }
   return 0;
 }
 [STAThread] static int Main(string[] args){
  try{
   Application.EnableVisualStyles();
   if(args.Length==2&&args[0]=="--pick")return Pick(args[1]);
   if(args.Length==1&&args[0]=="--offer"){using(var p=Run(true)){p.WaitForExit();return p.ExitCode;}}
   bool test=args.Length==1&&args[0]=="--smoke";
   bool first;
   using(var activate=new EventWaitHandle(false,EventResetMode.AutoReset,@"Local\HeTuMemory112.Open",out first)){
    if(!first&&!test){activate.Set();return 0;}
    var app=new System.Windows.Application();
    app.ShutdownMode=System.Windows.ShutdownMode.OnExplicitShutdown;
    using(var tray=new NotifyIcon())
    using(var menu=new ContextMenuStrip()){
     var window=new Workspace();
     bool quitting=false;
     Action reveal=()=>{window.Show();if(window.WindowState==System.Windows.WindowState.Minimized)window.WindowState=System.Windows.WindowState.Normal;window.Activate();};
     Action<int> exit=code=>{quitting=true;tray.Visible=false;app.Shutdown(code);};
     tray.Icon=Icon.ExtractAssociatedIcon(Application.ExecutablePath);
     tray.Text="河图记忆 · 单击打开";
     tray.Visible=!test;
     menu.Items.Add("打开河图记忆",null,(s,e)=>reveal());
     menu.Items.Add("退出河图",null,(s,e)=>exit(0));
     tray.ContextMenuStrip=menu;tray.MouseClick+=(s,e)=>{if(e.Button==MouseButtons.Left)reveal();};
     var timer=new DispatcherTimer{Interval=TimeSpan.FromMilliseconds(450)};
     window.Closing+=(s,e)=>{if(!quitting&&!test){e.Cancel=true;window.Hide();if(!window.Hinted){window.Hinted=true;tray.ShowBalloonTip(4000,"河图仍在运行","单击托盘图标重新打开，右键可退出。",ToolTipIcon.Info);}}};
     node=Run(false);BindService();
     timer.Tick+=(s,e)=>{
       if(quitting)return;
       if(node.HasExited){timer.Stop();window.Service(false);if(!test)MessageBox.Show("本机服务已关闭或授权已到期。请重新打开河图。","河图记忆");exit(2);return;}
       var hint=TrayHint(window.ProjectTitle,window.OnlineCount);
       if(tray.Text!=hint)tray.Text=hint;
       if(activate.WaitOne(0))reveal();
     };
     window.Loaded+=async(s,e)=>{
      if(window.Started)return;
      window.Started=true;
      try{
       var address=await node.StandardOutput.ReadLineAsync();
       if(address=="HETU_ERROR_IDENTITY")throw new Exception("项目身份已停用或工作空间不匹配。请核对账号和项目，保留原库。");
       if(address=="HETU_ERROR_RESTORE")throw new Exception("项目文件缺失或签名不匹配。请从同一份完整备份恢复，切勿删除原库。");
       if(address==null||address=="HETU_ERROR_OPEN")throw new Exception("本机服务未就绪。请检查程序是否完整，并查看用户目录 .hetu 下的 logs 启动记录。");
       // Drain subsequent project activation notices without ever writing credentials to logs.
       var drain=node.StandardOutput.ReadToEndAsync();
       await window.Start(address,test);
       if(test)exit(0);else timer.Start();
       GC.KeepAlive(drain);
      }catch(Exception err){
       if(test)File.WriteAllText("native-failure.txt",err.GetType().Name+" "+err.Message+"\n"+err.StackTrace);
       else MessageBox.Show("河图没有启动成功。\n"+err.Message,"河图记忆");
       exit(3);
      }
     };
     try{return app.Run(window);}
     finally{timer.Stop();tray.Visible=false;if(!node.HasExited){node.StandardInput.Close();if(!node.WaitForExit(5000)&&!node.HasExited){node.Kill();node.WaitForExit(2000);}}node.Dispose();if(job!=IntPtr.Zero)CloseHandle(job);}
    }
   }
  }catch(Exception e){if(args.Length==0)MessageBox.Show("启动失败，请完整解压后重试。\n"+e.Message,"河图记忆");return 1;}
 }
}
