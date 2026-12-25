using System;
using System.IO;
using System.Text;
using System.Drawing;
using System.Diagnostics;
using System.Windows.Forms;
using System.Threading;
using System.Windows.Threading;
[assembly:System.Reflection.AssemblyVersion("1.1.2.0")]
[assembly:System.Reflection.AssemblyProduct("河图记忆")]
class HeTu {
 static readonly string root=AppDomain.CurrentDomain.BaseDirectory;
 static Process node;
 static Process Run(bool offer){
   var start=new ProcessStartInfo(Path.Combine(root,@"runtime\node.exe"),"--experimental-transform-types \""+Path.Combine(root,@"scripts\hetu.mjs")+"\" "+(offer?"--offer-workspace":"--desktop"));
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
     tray.Text="河图记忆 · 双击打开";
     tray.Visible=!test;
     menu.Items.Add("打开河图记忆",null,(s,e)=>reveal());
     menu.Items.Add("退出河图",null,(s,e)=>exit(0));
     tray.ContextMenuStrip=menu;tray.DoubleClick+=(s,e)=>reveal();
     var timer=new DispatcherTimer{Interval=TimeSpan.FromMilliseconds(450)};
     window.Closing+=(s,e)=>{if(!quitting&&!test){e.Cancel=true;window.Hide();if(!window.Hinted){window.Hinted=true;tray.ShowBalloonTip(4000,"河图仍在运行","双击托盘图标重新打开，右键可退出。",ToolTipIcon.Info);}}};
     node=Run(false);
     timer.Tick+=(s,e)=>{
       if(quitting)return;
       if(node.HasExited){timer.Stop();if(!test)MessageBox.Show("本机服务已关闭或授权已到期。请重新打开河图。","河图记忆");exit(2);return;}
       if(activate.WaitOne(0))reveal();
     };
     window.Loaded+=async(s,e)=>{
      if(window.Started)return;
      window.Started=true;
      try{
       var address=await node.StandardOutput.ReadLineAsync();
       if(address==null)throw new Exception("本机服务启动失败，请检查目录权限。");
       // Drain subsequent project activation notices without ever writing credentials to logs.
       var drain=node.StandardOutput.ReadToEndAsync();
       await window.Start(address,test);
       if(test)exit(0);else timer.Start();
       GC.KeepAlive(drain);
      }catch(Exception err){
       if(test)File.WriteAllText("native-failure.txt",err.GetType().Name+" "+err.Message+"\n"+err.StackTrace);
       else MessageBox.Show("工作台启动失败，请检查程序是否完整及本机数据目录权限。\n"+err.Message,"河图记忆");
       exit(3);
      }
     };
     try{return app.Run(window);}
     finally{timer.Stop();tray.Visible=false;if(!node.HasExited){node.StandardInput.Close();if(!node.WaitForExit(5000)&&!node.HasExited){node.Kill();node.WaitForExit(2000);}}node.Dispose();}
    }
   }
  }catch(Exception e){if(args.Length==0)MessageBox.Show("启动失败，请完整解压后重试。\n"+e.Message,"河图记忆");return 1;}
 }
}
