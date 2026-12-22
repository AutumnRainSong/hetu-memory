using System;
using System.IO;
using System.Text;
using System.Drawing;
using System.Diagnostics;
using System.Windows.Forms;
using System.Threading;
using System.Text.RegularExpressions;
class HeTu {
 static readonly string root=AppDomain.CurrentDomain.BaseDirectory;
 static Process node;
 static string current;
 static bool stopping;
 static void Open(){
   if(current!=null)try{Process.Start(new ProcessStartInfo(current){UseShellExecute=true});}catch{MessageBox.Show("未能启动默认浏览器。请检查 Windows 默认应用。");}
 }
 static Process Run(bool offer){
   var start=new ProcessStartInfo(Path.Combine(root,@"runtime\node.exe"),"--experimental-transform-types \""+Path.Combine(root,@"scripts\hetu.mjs")+"\" "+(offer?"--offer-workspace":"--desktop"));
   start.WorkingDirectory=offer?Environment.CurrentDirectory:root;
   start.CreateNoWindow=true;start.UseShellExecute=false;
   start.RedirectStandardInput=true;start.RedirectStandardOutput=true;
   return Process.Start(start);
 }
 static void Stop(){
   stopping=true;
   if(node!=null&&!node.HasExited){node.StandardInput.Close();node.WaitForExit(4000);}
   Application.ExitThread();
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
   if(args.Length==1&&args[0]=="--smoke"){
     node=Run(false);var line=node.StandardOutput.ReadLine();Stop();return line!=null&&line.StartsWith("http://127.0.0.1:")?0:1;
   }
   bool first;
   using(var activate=new EventWaitHandle(false,EventResetMode.AutoReset,@"Local\HeTuMemory112.Open",out first)){
    if(!first){activate.Set();return 0;}
    using(var tray=new NotifyIcon())
    using(var menu=new ContextMenuStrip())
    using(var timer=new System.Windows.Forms.Timer{Interval=350}){
     tray.Icon=Icon.ExtractAssociatedIcon(Application.ExecutablePath);
     tray.Text="河图记忆 · 正在启动";tray.Visible=true;
     menu.Items.Add("打开河图工作台",null,(s,e)=>Open());
     menu.Items.Add("退出工作台",null,(s,e)=>Stop());
     tray.ContextMenuStrip=menu;tray.DoubleClick+=(s,e)=>Open();
     node=Run(false);string next=null;object gate=new object();
     node.OutputDataReceived+=(s,e)=>{if(e.Data!=null&&Regex.IsMatch(e.Data,@"^http://127\.0\.0\.1:\d+/#[a-f0-9]{64}$"))lock(gate)next=e.Data;};
     node.BeginOutputReadLine();
     timer.Tick+=(s,e)=>{
       if(node.HasExited){if(!stopping)MessageBox.Show(current==null?"启动失败。请检查安装包是否完整、数据目录是否可写以及 .hetu 下的日志。":"工作台已关闭或授权到期，请重新启动河图。","河图记忆");Application.ExitThread();return;}
       bool open=activate.WaitOne(0);
       lock(gate){if(next!=null){open=open||current==null;current=next;next=null;tray.Text="河图记忆 · 本机服务运行中";}}
       if(open)Open();
     };
     timer.Start();Application.Run();tray.Visible=false;
    }
   }
   return 0;
  }catch(Exception e){if(args.Length==0)MessageBox.Show("启动失败，请完整解压后重试。\n"+e.Message,"河图记忆");return 1;}
 }
}
