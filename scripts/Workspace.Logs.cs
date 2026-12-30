using System;
using System.Linq;
using System.IO;
using System.Net;
using System.Text;
using System.Text.RegularExpressions;
using System.Collections.Generic;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using System.Windows;
using System.Windows.Media;
using System.Windows.Media.Imaging;
using System.Windows.Controls;
using System.Windows.Input;
using System.Windows.Threading;
using D=System.Collections.Generic.Dictionary<string,object>;
using Forms=System.Windows.Forms;

partial class Workspace {
 // Never truncate the chosen file in place. A never-before-seen destination
 // uses Move, so a newly appeared file cannot be silently overwritten.
 static void SaveDiagnostic(string path,string json,bool replace){
  string file=Path.GetFullPath(path);
  if(!String.Equals(Path.GetExtension(file),".json",StringComparison.OrdinalIgnoreCase)||
     file.Substring(2).Contains(":"))throw new IOException();
  for(var d=new DirectoryInfo(Path.GetDirectoryName(file));d!=null;d=d.Parent)
    if((d.Attributes&FileAttributes.ReparsePoint)!=0)throw new IOException();
  string temp=Path.Combine(Path.GetDirectoryName(file),".hetu-"+Guid.NewGuid().ToString("N")+".tmp");
  bool created=false;
  try{
   using(var stream=new FileStream(temp,FileMode.CreateNew,FileAccess.Write,FileShare.None)){
    created=true;var bytes=Encoding.UTF8.GetBytes(json);
    stream.Write(bytes,0,bytes.Length);stream.Flush(true);
   }
   if(replace){
    if((File.GetAttributes(file)&(FileAttributes.ReparsePoint|FileAttributes.Directory))!=0)
      throw new IOException();
    File.Replace(temp,file,null);
   }else File.Move(temp,file);
   created=false;
  }finally{if(created)File.Delete(temp);}
 }
 static void VerifyDiagnostic(){
   string path=Path.Combine(Path.GetTempPath(),"HeTu-check-"+Guid.NewGuid().ToString("N")+".json");
   SaveDiagnostic(path,"{}",false);
   try{
    bool refused=false;
    try{SaveDiagnostic(path,"bad",false);}catch(IOException){refused=true;}
    if(!refused||File.ReadAllText(path)!="{}")throw new IOException("Create conflict");
    SaveDiagnostic(path,"[1]",true);
    if(File.ReadAllText(path)!="[1]")throw new IOException("Replace failed");
   }finally{File.Delete(path);}
 }
 void Logs(){
  var box=Card(body,"本机运行状况");
  Say(box,"数据库版本 "+S(state,"schema")+"   ·   可用空间 "+S(state,"free")+" MiB");
  var tools=Row(box);Btn(tools,"检查数据库",()=>Act(new{action="check"}),true);Btn(tools,"操作说明书",Manual);
  Btn(tools,"导出脱敏诊断包",()=>{
    var file=new Microsoft.Win32.SaveFileDialog{FileName="HeTu-diagnostics.json",Filter="诊断摘要|*.json",OverwritePrompt=false,DereferenceLinks=false};
    if(file.ShowDialog(this)!=true)return;
    try{
      var textJson=new JavaScriptSerializer().Serialize(O(state,"diagnostic"));
      bool replace=File.Exists(file.FileName);
      if(replace&&!Confirm("已存在同名文件。确定用新诊断摘要替换它？\n"+file.FileName))return;
      SaveDiagnostic(file.FileName,textJson,replace);
      Notify("已导出版本、系统和最近运行记录的分类计数。未包含原文、路径或身份。");
    }catch(IOException){Notify("无法保存。请选择本机普通文件夹，确认文件未被占用，或换一个 .json 文件名。",true);}
    catch(UnauthorizedAccessException){Notify("请换一个可以写入的目录。",true);}
  });
  Say(box,"按错误码、事件名称或追踪号筛选",13);var search=Field(box,filter);search.ToolTip="输入错误码、事件或追踪号";
  var only=Check(box,"只看异常",errorsOnly);var display=Card(body,"最近运行记录");
  var list=Put(display,new StackPanel());var copy=Btn(tools,"复制筛选结果",()=>{});
  var text=new StringBuilder();
  Action update=()=>{
    filter=search.Text.Trim();errorsOnly=only.IsChecked==true;list.Children.Clear();text.Clear();
    foreach(var r in Rows(state,"logs")){
     var bad=S(r,"status")=="error"||S(r,"status")=="interrupted";if(errorsOnly&&!bad)continue;
     var line=Date(V(r,"time"))+"    "+S(r,"event")+"    "+S(r,"status")+"    "+S(r,"code");
     var detail=(S(r,"trace")==""?"":"追踪号  "+S(r,"trace"))+(S(r,"ms")==""?"":"     "+S(r,"ms")+" ms");
     if((line+detail).IndexOf(filter,StringComparison.OrdinalIgnoreCase)<0)continue;
     Say(list,line,14,bad?Rust:Ink,true);text.AppendLine(line);if(detail!=""){Say(list,detail,12);text.AppendLine(detail);}Rule(list);
    }
    if(text.Length==0)Say(list,"没有匹配的记录。");
  };update();search.TextChanged+=(s,e)=>update();only.Click+=(s,e)=>update();copy.Click+=(s,e)=>{if(text.Length>0)Copy(text.ToString());};
 }
}
